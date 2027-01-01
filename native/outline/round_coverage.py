"""Round shared raster-grid boundaries in Blood, streaming FlatGeobuf through GDAL."""
import argparse
from contextlib import contextmanager, ExitStack
import ctypes as c
import math
import os
from pathlib import Path
import tempfile

import numpy as np


def foreign(library, name, slices, scalars, result):
    fn = getattr(library, name)
    fn.argtypes = [*([c.c_void_p, c.c_size_t] * slices), *scalars]
    fn.restype = result
    return fn


def descriptors(*arrays):
    return [value for array in arrays for value in (array.ctypes.data, array.size)]


class VectorIO:
    def __init__(self, library):
        gdal = c.CDLL(str(library.resolve()))
        ptr, integer, string = c.c_void_p, c.c_int, c.c_char_p
        signatures = {
            "GDALAllRegister": (None,),
            "GDALOpenEx": (ptr, string, c.c_uint, ptr, ptr, ptr),
            "GDALClose": (integer, ptr),
            "GDALGetDriverByName": (ptr, string),
            "GDALCreate": (ptr, ptr, string, integer, integer, integer, integer, ptr),
            "GDALDatasetGetLayer": (ptr, ptr, integer),
            "GDALDatasetCreateLayer": (ptr, ptr, string, ptr, integer, c.POINTER(string)),
            "OGR_L_GetSpatialRef": (ptr, ptr),
            "OGR_L_GetLayerDefn": (ptr, ptr),
            "OGR_L_GetNextFeature": (ptr, ptr),
            "OGR_L_ResetReading": (None, ptr),
            "OGR_L_CreateField": (integer, ptr, ptr, integer),
            "OGR_L_CreateFeature": (integer, ptr, ptr),
            "OGR_FD_GetFieldIndex": (integer, ptr, string),
            "OGR_Fld_Create": (ptr, string, integer),
            "OGR_Fld_Destroy": (None, ptr),
            "OGR_F_Create": (ptr, ptr),
            "OGR_F_Destroy": (None, ptr),
            "OGR_F_GetFieldAsInteger": (integer, ptr, integer),
            "OGR_F_SetFieldInteger": (None, ptr, integer, integer),
            "OGR_F_GetGeometryRef": (ptr, ptr),
            "OGR_F_SetGeometryDirectly": (integer, ptr, ptr),
            "OGR_G_CreateGeometry": (ptr, integer),
            "OGR_G_GetGeometryType": (integer, ptr),
            "OGR_G_GetGeometryCount": (integer, ptr),
            "OGR_G_GetGeometryRef": (ptr, ptr, integer),
            "OGR_G_GetPointCount": (integer, ptr),
            "OGR_G_GetPoints": (integer, ptr, ptr, integer, ptr, integer, ptr, integer),
            "OGR_G_SetPoints": (None, ptr, integer, ptr, integer, ptr, integer, ptr, integer),
            "OGR_G_AddGeometryDirectly": (integer, ptr, ptr),
        }
        for name, (result, *args) in signatures.items():
            fn = getattr(gdal, name)
            fn.argtypes, fn.restype = args, result
            setattr(self, name, fn)
        self.GDALAllRegister()

    @contextmanager
    def dataset(self, handle):
        if not handle:
            raise OSError("GDAL could not open or create the coverage")
        try:
            yield handle
        finally:
            if self.GDALClose(handle):
                raise OSError("GDAL could not finalize the coverage")

    @contextmanager
    def feature(self, handle):
        if not handle:
            raise OSError("GDAL could not allocate a feature")
        try:
            yield handle
        finally:
            self.OGR_F_Destroy(handle)

    def features(self, layer):
        while handle := self.OGR_L_GetNextFeature(layer):
            with self.feature(handle):
                yield handle

    def rings(self, feature):
        polygon = self.OGR_F_GetGeometryRef(feature)
        if not polygon or self.OGR_G_GetGeometryType(polygon) != 3:
            raise ValueError("Expected a two-dimensional Polygon coverage")
        for index in range(self.OGR_G_GetGeometryCount(polygon)):
            yield self.OGR_G_GetGeometryRef(polygon, index)

    def grid_ring(self, ring, origin, scale, size):
        count = self.OGR_G_GetPointCount(ring)
        xy = np.empty((count, 2), dtype=np.float64)
        got = self.OGR_G_GetPoints(ring, xy.ctypes.data, 16, xy.ctypes.data + 8, 16, None, 0)
        if got != count or count < 4:
            raise ValueError("Invalid coverage ring")
        xy -= origin
        xy /= scale
        grid = np.rint(xy)
        if not (np.all(np.abs(xy-grid) <= 1e-5) and np.all(grid >= 0) and np.all(grid <= size)):
            raise ValueError("Coverage vertex is outside the raster grid")
        packed = grid[:, 0].astype(np.uint32) | (grid[:, 1].astype(np.uint32) << 16)
        if packed[0] != packed[-1]:
            raise ValueError("Expected a closed ring")
        return packed

    def layer(self, dest, srs):
        if not srs:
            raise ValueError("The source coverage is missing its CRS")
        options = (c.c_char_p * 2)(b"SPATIAL_INDEX=NO", None)
        layer = self.GDALDatasetCreateLayer(dest, b"data", srs, 3, options)
        if not layer:
            raise OSError("Could not create the FlatGeobuf layer")
        field = self.OGR_Fld_Create(b"code", 0)
        try:
            if self.OGR_L_CreateField(layer, field, 1):
                raise OSError("Could not create the code field")
        finally:
            self.OGR_Fld_Destroy(field)
        return layer


def round_layer(io, source, target, kernel, width, height, bounds, cap, passes):
    west, south, east, north = bounds
    origin = np.array([west, north])
    scale = np.array([(east-west)/width, -(north-south)/height])
    size = np.array([width, height])
    mask = np.zeros((height+1)*(width+1), dtype=np.uint8)
    scratch = np.empty(0, dtype=np.uint64)
    paths = [np.empty((0, 2), dtype=np.float64) for _ in range(3)]
    library = c.CDLL(str(kernel.resolve()))
    mark = foreign(library, "mark_outline_edges", 2, (c.c_uint32,), c.c_uint64)
    collect = foreign(library, "collect_outline_points", 3, (c.c_uint32, c.c_uint32), c.c_uint64)
    rounding = foreign(library, "round_outline", 4, (c.c_double, c.c_uint32), c.c_uint64)
    field = io.OGR_FD_GetFieldIndex(io.OGR_L_GetLayerDefn(source), b"code")
    if field < 0:
        raise ValueError("The source coverage is missing its code field")

    for feature in io.features(source):
        for ring in io.rings(feature):
            packed = io.grid_ring(ring, origin, scale, size)
            if mark(*descriptors(packed, mask), width):
                raise ValueError("Expected axis-aligned raster-grid edges")

    io.OGR_L_ResetReading(source)
    definition = io.OGR_L_GetLayerDefn(target)
    for feature in io.features(source):
        with io.feature(io.OGR_F_Create(definition)) as output:
            polygon = io.OGR_G_CreateGeometry(3)
            if io.OGR_F_SetGeometryDirectly(output, polygon):
                raise OSError("Could not attach the output polygon")
            io.OGR_F_SetFieldInteger(output, 0, io.OGR_F_GetFieldAsInteger(feature, field))
            for ring in io.rings(feature):
                packed = io.grid_ring(ring, origin, scale, size)
                x = (packed & 65535).astype(np.int32)
                y = (packed >> 16).astype(np.int32)
                capacity = int(np.maximum(np.abs(np.diff(x)) + np.abs(np.diff(y)), 1).sum())
                if capacity > len(scratch):
                    scratch = np.empty(capacity, dtype=np.uint64)
                n = collect(*descriptors(packed, mask, scratch), width, height)
                if n < 3:
                    raise ValueError("Coverage ring has fewer than three corners")
                # Chains share endpoints. Each pass can write two points per edge.
                capacity = (2*n << passes) + 1
                if capacity > len(paths[0]):
                    paths = [np.empty((capacity, 2), dtype=np.float64) for _ in paths]
                count = rounding(*descriptors(scratch[:n], *paths), cap, passes)
                xy = paths[-1][:count]
                xy *= scale
                xy += origin
                rounded = io.OGR_G_CreateGeometry(101)
                io.OGR_G_SetPoints(rounded, count, xy.ctypes.data, 16, xy.ctypes.data + 8, 16, None, 0)
                if io.OGR_G_AddGeometryDirectly(polygon, rounded):
                    raise OSError("Could not attach the rounded ring")
            if io.OGR_L_CreateFeature(target, output):
                raise OSError("Could not write the rounded polygon")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("input", "output", "kernel", "gdal"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--size", nargs=2, type=int, required=True, metavar=("WIDTH", "HEIGHT"))
    parser.add_argument("--bounds", nargs=4, type=float, required=True, metavar=("WEST", "SOUTH", "EAST", "NORTH"))
    parser.add_argument("--cap", type=float, required=True)
    parser.add_argument("--passes", type=int, default=1)
    args = parser.parse_args()
    width, height = args.size
    west, south, east, north = args.bounds
    if not (0 < width < 65536 and 0 < height < 65536):
        parser.error("grid sides must be between 1 and 65535")
    if not (all(map(math.isfinite, args.bounds)) and west < east and south < north):
        parser.error("expected finite bounds with positive width and height")
    if not math.isfinite(args.cap) or args.cap < 0 or not 0 <= args.passes < 32:
        parser.error("cap must be finite and nonnegative, with 0–31 passes")
    if args.input.resolve() == args.output.resolve():
        parser.error("input and output must be different files")

    io = VectorIO(args.gdal)
    with tempfile.TemporaryDirectory(prefix="blood-outline-", dir=args.output.parent) as temp:
        staged = Path(temp) / "rounded.fgb"
        with ExitStack() as stack:
            src = stack.enter_context(io.dataset(io.GDALOpenEx(os.fsencode(args.input), 4, None, None, None)))
            layer = io.GDALDatasetGetLayer(src, 0)
            if not layer:
                raise ValueError("Expected a source coverage layer")
            driver = io.GDALGetDriverByName(b"FlatGeobuf")
            dest = stack.enter_context(io.dataset(io.GDALCreate(driver, os.fsencode(staged), 0, 0, 0, 0, None)))
            target = io.layer(dest, io.OGR_L_GetSpatialRef(layer))
            round_layer(io, layer, target, args.kernel, width, height, args.bounds, args.cap, args.passes)
        os.replace(staged, args.output)


if __name__ == "__main__":
    main()
