import math
import os


def same_file_version(stat: os.stat_result, size: int, mtime: float) -> bool:
    # SMB and native Linux stat can round the same timestamp differently.
    # Never use relative tolerance: epoch-sized timestamps would hide real edits.
    return stat.st_size == size and math.isclose(stat.st_mtime, mtime, rel_tol=0, abs_tol=1e-6)
