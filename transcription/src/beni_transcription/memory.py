"""The memory that comes back to the service, as the system counts it.

The Mac compresses the memory that nothing has touched for a while, and writes what does not fit in
RAM to its swap file. The model's weights and MLX's buffers may be such memory after the idle spell
between two questions, and the first inference after it would then have to read them back (the
hypothesis of #226). These counters tell how many pages came back while something ran, so that the
service can say it of each silent inference and each transcription.

The process's own counters come from getrusage: its page-ins are the faults that needed I/O, its
minor faults the faults that needed none. Memory that the compressor gives back counts as minor
faults, one per page, and hardly ever as page-ins: on macOS 27.3, 512 MB left idle for 5 s and for
120 s were evicted down to 14 MB and 9 MB, and touching them again took 0.19 s each time and moved
the minor faults by 32,802 each time and the page-ins by 0 and 20.

The Mac's counters come from the kernel, which counts for every process, so the service's own are
not told apart in them: a silent inference of 60 ms sees what others swap in during that time.
"""

import ctypes
import functools
import resource
import sys
from collections.abc import Callable
from dataclasses import dataclass, fields

# From <mach/host_info.h>: the flavor of host_statistics64 that asks for vm_statistics64, and the
# size of its revision 1, in the integers that the call counts in. Revision 0, of 24 integers, ends
# before the counters of decompressions and swap-ins, so a kernel that gives no more gives neither.
HOST_VM_INFO64 = 4
VM_STATISTICS64_REV1_COUNT = 38
SYSTEM_LIBRARY = "/usr/lib/libSystem.B.dylib"
KERN_SUCCESS = 0


@dataclass(frozen=True)
class MemoryCounters:
    """Counters of the memory that comes back, each None when the system does not give it.

    A reading, from read_memory_counters, holds counters that only go up. The difference between
    two readings, from since, holds what came back between them.
    """

    # Faults of this process that needed I/O (ru_majflt): pages read from the swap file or a file.
    process_page_ins: int | None
    # Faults of this process that needed none (ru_minflt): pages that the compressor gave back, and
    # pages used for the first time.
    process_minor_faults: int | None
    # Pages that the Mac swapped in, for every process.
    host_swap_ins: int | None
    # Pages that the Mac decompressed, for every process.
    host_decompressions: int | None

    def since(self, earlier: MemoryCounters) -> MemoryCounters:
        """What came back after the earlier reading, counter by counter.

        A counter that either reading lacks is left out, and so is one that went down, as a counter
        that wrapped around would make it: such a figure cannot be right.
        """
        return MemoryCounters(
            **{
                field.name: _subtract(getattr(self, field.name), getattr(earlier, field.name))
                for field in fields(self)
            }
        )

    def given(self) -> dict[str, int]:
        """The figures that the system gave, by the name of their counter."""
        figures: dict[str, int] = {}
        for field in fields(self):
            value: int | None = getattr(self, field.name)
            if value is not None:
                figures[field.name] = value
        return figures

    def log_fields(self) -> list[str]:
        """The figures that the system gave, as the fields of a log line: "host_swap_ins=3"."""
        return [f"{name}={value}" for name, value in self.given().items()]


class VmStatistics64(ctypes.Structure):
    """Revision 1 of the kernel's vm_statistics64, as <mach/vm_statistics.h> lays it out.

    Natural alignment gives the offsets of the header: its 32-bit counters come in pairs, and each
    64-bit one is aligned to 8. On macOS 27.3 this structure is 152 bytes, the size of revision 1,
    and each counter read through it fell between the two runs of vm_stat that bracketed the
    reading, which prints the same structure.
    """

    _fields_ = [
        ("free_count", ctypes.c_uint32),
        ("active_count", ctypes.c_uint32),
        ("inactive_count", ctypes.c_uint32),
        ("wire_count", ctypes.c_uint32),
        ("zero_fill_count", ctypes.c_uint64),
        ("reactivations", ctypes.c_uint64),
        ("pageins", ctypes.c_uint64),
        ("pageouts", ctypes.c_uint64),
        ("faults", ctypes.c_uint64),
        ("cow_faults", ctypes.c_uint64),
        ("lookups", ctypes.c_uint64),
        ("hits", ctypes.c_uint64),
        ("purges", ctypes.c_uint64),
        ("purgeable_count", ctypes.c_uint32),
        ("speculative_count", ctypes.c_uint32),
        # Added in revision 1: from here, a kernel that stops at revision 0 gives nothing.
        ("decompressions", ctypes.c_uint64),
        ("compressions", ctypes.c_uint64),
        ("swapins", ctypes.c_uint64),
        ("swapouts", ctypes.c_uint64),
        ("compressor_page_count", ctypes.c_uint32),
        ("throttled_count", ctypes.c_uint32),
        ("external_page_count", ctypes.c_uint32),
        ("internal_page_count", ctypes.c_uint32),
        ("total_uncompressed_pages_in_compressor", ctypes.c_uint64),
    ]

    decompressions: int
    swapins: int


@dataclass(frozen=True)
class VmStatisticsReading:
    """What host_statistics64 answered: its return code, how many integers it filled, and them."""

    kern_return: int
    filled_integers: int
    statistics: VmStatistics64


def read_vm_statistics() -> VmStatisticsReading:
    """Asks the kernel for the Mac's virtual memory statistics.

    Raises OSError when it cannot be asked: off a Mac, or when libSystem lacks the call.
    """
    host_statistics64, host = _find_host()
    statistics = VmStatistics64()
    # The call writes at most as many integers as the count says, which the buffer holds.
    count = ctypes.c_uint32(ctypes.sizeof(statistics) // ctypes.sizeof(ctypes.c_int))
    kern_return = host_statistics64(
        host, HOST_VM_INFO64, ctypes.byref(statistics), ctypes.byref(count)
    )
    return VmStatisticsReading(int(kern_return), count.value, statistics)


def read_memory_counters(
    read_statistics: Callable[[], VmStatisticsReading] = read_vm_statistics,
) -> MemoryCounters:
    """Reads the counters as they are now, for since to subtract from another reading."""
    usage = resource.getrusage(resource.RUSAGE_SELF)
    statistics = _find_statistics(read_statistics)
    return MemoryCounters(
        process_page_ins=usage.ru_majflt,
        process_minor_faults=usage.ru_minflt,
        host_swap_ins=None if statistics is None else statistics.swapins,
        host_decompressions=None if statistics is None else statistics.decompressions,
    )


def _find_statistics(
    read_statistics: Callable[[], VmStatisticsReading],
) -> VmStatistics64 | None:
    """The statistics, or None when the kernel did not give the counters of revision 1."""
    try:
        reading = read_statistics()
    except OSError:
        return None
    if reading.kern_return != KERN_SUCCESS or reading.filled_integers < VM_STATISTICS64_REV1_COUNT:
        return None
    return reading.statistics


def _subtract(later: int | None, earlier: int | None) -> int | None:
    if later is None or earlier is None or later < earlier:
        return None
    return later - earlier


@functools.cache
def _find_host() -> tuple[Callable[..., int], int]:
    """The call and the host port to ask it with.

    The port is asked for once, as each call of mach_host_self adds a reference to it.
    """
    if sys.platform != "darwin":
        raise OSError("only a Mac counts the memory that it swaps in")
    library = ctypes.CDLL(SYSTEM_LIBRARY)
    try:
        mach_host_self = library.mach_host_self
        host_statistics64 = library.host_statistics64
    except AttributeError as error:
        # ctypes raises AttributeError for a symbol that the library lacks. A reading is asked for
        # between requests and inside one, so it must give OSError, which its callers expect.
        raise OSError(f"{SYSTEM_LIBRARY} lacks a call that counts memory: {error}") from error
    mach_host_self.restype = ctypes.c_uint32
    mach_host_self.argtypes = []
    host_statistics64.restype = ctypes.c_int
    host_statistics64.argtypes = [
        ctypes.c_uint32,
        ctypes.c_int,
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_uint32),
    ]
    return host_statistics64, int(mach_host_self())
