# Prints the lifetime peak memory footprint of macOS process <pid> in bytes:
# rusage_info_v4.ri_lifetime_max_phys_footprint from proc_pid_rusage. The
# footprint counts pages macOS has compressed or swapped out, which resident
# memory leaves out. See bench/memory-sampler.cjs.
import ctypes
import sys

info = (ctypes.c_uint64 * 64)()
system = ctypes.CDLL("/usr/lib/libSystem.dylib")
if system.proc_pid_rusage(int(sys.argv[1]), 4, ctypes.byref(info)) != 0:
    sys.exit(1)
# A 16-byte uuid, then uint64 fields; the lifetime maximum is field 28.
print(info[2 + 28])
