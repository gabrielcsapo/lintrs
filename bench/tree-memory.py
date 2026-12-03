# Samples the memory of every process descending from <root> (other than this
# sampler) every <interval> seconds until SIGTERM, then writes
# {"peak": bytes, "samples": [[milliseconds, bytes], ...]} to <out>.
#
# The sum covers tools that run as several processes (oxlint runs its typed
# rules in a separate tsgolint process; the lintrs command starts a Node host).
# macOS: each process's physical footprint, which counts pages the system has
# compressed or swapped out; resident memory leaves them out, so a large
# process on a busy machine reports less than it uses. Linux: resident memory.
import ctypes
import json
import os
import signal
import sys
import time

root, interval, out = int(sys.argv[1]), float(sys.argv[2]), sys.argv[3]
me = os.getpid()
stop = False


def on_term(*_):
    global stop
    stop = True


signal.signal(signal.SIGTERM, on_term)

if sys.platform == "darwin":
    system = ctypes.CDLL("/usr/lib/libSystem.dylib")
    info = (ctypes.c_uint64 * 64)()
    pids = (ctypes.c_int * 4096)()

    def children(pid):
        n = system.proc_listchildpids(pid, pids, ctypes.sizeof(pids))
        return list(pids[: max(n, 0)])

    def memory(pid):
        if system.proc_pid_rusage(pid, 4, ctypes.byref(info)) != 0:
            return 0
        # rusage_info_v4: a 16-byte uuid, then uint64 fields; 7 is ri_phys_footprint.
        return info[2 + 7]

else:

    def children(pid):
        found = []
        try:
            for task in os.listdir(f"/proc/{pid}/task"):
                with open(f"/proc/{pid}/task/{task}/children") as f:
                    found += [int(child) for child in f.read().split()]
        except OSError:
            pass
        return found

    def memory(pid):
        try:
            with open(f"/proc/{pid}/status") as f:
                for line in f:
                    if line.startswith("VmRSS:"):
                        return int(line.split()[1]) * 1024
        except OSError:
            pass
        return 0


start = time.monotonic()
samples = []
while not stop:
    total, todo = 0, children(root)
    while todo:
        pid = todo.pop()
        if pid != me:
            total += memory(pid)
            todo += children(pid)
    samples.append([round((time.monotonic() - start) * 1000), total])
    time.sleep(interval)
peak = max((bytes for _, bytes in samples), default=0)
with open(out + ".tmp", "w") as f:
    json.dump({"peak": peak, "samples": samples}, f)
os.replace(out + ".tmp", out)
