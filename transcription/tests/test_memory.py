"""The memory counters: what a reading gives, what two readings give, and what is left out.

The kernel is faked to say what it can say and to fail as it can fail. One class reads the real
system, on a Mac, since the faked kernel cannot tell that the structure that it fills is the one
that the real kernel fills.
"""

import contextlib
import ctypes
import mmap
import resource
import sys
import unittest
from collections.abc import Callable, Iterator
from types import SimpleNamespace
from unittest import mock

from beni_transcription import memory
from beni_transcription.memory import (
    KERN_SUCCESS,
    VM_STATISTICS64_REV1_COUNT,
    MemoryCounters,
    VmStatistics64,
    VmStatisticsReading,
    read_memory_counters,
    read_vm_statistics,
)

# KERN_FAILURE of <mach/kern_return.h>.
KERN_FAILURE = 5
# HOST_VM_INFO64_REV0_COUNT of <mach/host_info.h>: the integers of revision 0, which ends before the
# counters of decompressions and swap-ins.
VM_STATISTICS64_REV0_COUNT = 24
# The two calls of libSystem that a reading makes.
LIBSYSTEM_CALLS = ("mach_host_self", "host_statistics64")


class MemoryCountersTest(unittest.TestCase):
    def test_gives_what_came_back_between_two_readings_counter_by_counter(self) -> None:
        earlier = MemoryCounters(
            process_page_ins=1,
            process_minor_faults=10,
            host_swap_ins=100,
            host_decompressions=1_000,
        )
        later = MemoryCounters(
            process_page_ins=3,
            process_minor_faults=15,
            host_swap_ins=100,
            host_decompressions=1_700,
        )

        self.assertEqual(
            later.since(earlier),
            MemoryCounters(
                process_page_ins=2,
                process_minor_faults=5,
                host_swap_ins=0,
                host_decompressions=700,
            ),
        )

    def test_leaves_out_a_counter_that_either_reading_lacks(self) -> None:
        full = MemoryCounters(1, 2, 3, 4)
        without_swap_ins = MemoryCounters(1, 2, None, 4)

        self.assertEqual(full.since(without_swap_ins), MemoryCounters(0, 0, None, 0))
        self.assertEqual(without_swap_ins.since(full), MemoryCounters(0, 0, None, 0))

    def test_leaves_out_a_counter_that_went_down(self) -> None:
        # The process's counters are 32-bit in the kernel, and a counter that wrapped around reads
        # lower than before: the figure that it would give cannot be right.
        earlier = MemoryCounters(2_147_483_000, 5, 5, 5)
        later = MemoryCounters(12, 6, 6, 6)

        self.assertEqual(later.since(earlier), MemoryCounters(None, 1, 1, 1))

    def test_gives_the_figures_that_the_system_gave_by_the_name_of_their_counter(self) -> None:
        counters = MemoryCounters(
            process_page_ins=0,
            process_minor_faults=12,
            host_swap_ins=None,
            host_decompressions=7,
        )

        self.assertEqual(
            counters.given(),
            {"process_page_ins": 0, "process_minor_faults": 12, "host_decompressions": 7},
        )

    def test_writes_the_figures_that_the_system_gave_as_the_fields_of_a_log_line(self) -> None:
        counters = MemoryCounters(0, 12, None, 7)

        self.assertEqual(
            counters.log_fields(),
            ["process_page_ins=0", "process_minor_faults=12", "host_decompressions=7"],
        )

    def test_writes_no_field_when_the_system_gave_no_figure(self) -> None:
        self.assertEqual(MemoryCounters(None, None, None, None).log_fields(), [])


class ReadMemoryCountersTest(unittest.TestCase):
    def test_reads_the_hosts_swap_ins_and_decompressions_and_no_other_counter(self) -> None:
        # The other counters of the structure hold figures that would stand out if read instead.
        statistics = make_statistics(
            pageins=1_000,
            pageouts=2_000,
            compressions=3_000,
            swapouts=4_000,
            swapins=7,
            decompressions=9,
        )

        counters = read_memory_counters(answer(statistics))

        self.assertEqual(counters.host_swap_ins, 7)
        self.assertEqual(counters.host_decompressions, 9)

    def test_reads_the_process_page_ins_and_minor_faults_from_getrusage(self) -> None:
        # The other counters of getrusage hold figures that would stand out if read instead.
        usage = SimpleNamespace(ru_majflt=3, ru_minflt=500, ru_nswap=900, ru_inblock=800)

        with mock.patch.object(resource, "getrusage", return_value=usage) as getrusage:
            counters = read_memory_counters(answer(make_statistics()))

        getrusage.assert_called_once_with(resource.RUSAGE_SELF)
        self.assertEqual(counters.process_page_ins, 3)
        self.assertEqual(counters.process_minor_faults, 500)

    def test_leaves_out_the_hosts_counters_when_the_kernel_refuses(self) -> None:
        # It fills the whole structure and says that it failed: only the return code tells.
        refused = VmStatisticsReading(
            KERN_FAILURE,
            VM_STATISTICS64_REV1_COUNT,
            make_statistics(swapins=7, decompressions=9),
        )

        counters = read_memory_counters(lambda: refused)

        self.assert_only_the_process_counters_are_given(counters)

    def test_leaves_out_the_hosts_counters_when_the_kernel_fills_no_more_than_revision_zero(
        self,
    ) -> None:
        # Revision 0 ends before the counters, so what the structure holds there is not theirs.
        revision_zero = VmStatisticsReading(
            KERN_SUCCESS,
            VM_STATISTICS64_REV0_COUNT,
            make_statistics(swapins=7, decompressions=9),
        )

        counters = read_memory_counters(lambda: revision_zero)

        self.assert_only_the_process_counters_are_given(counters)

    def test_leaves_out_the_hosts_counters_when_the_system_cannot_be_asked(self) -> None:
        def cannot_be_asked() -> VmStatisticsReading:
            raise OSError("only a Mac counts the memory that it swaps in")

        counters = read_memory_counters(cannot_be_asked)

        self.assert_only_the_process_counters_are_given(counters)

    def test_leaves_out_the_hosts_counters_when_libsystem_lacks_a_call(self) -> None:
        # The service reads the counters between requests and inside one, so a reading that raised
        # anything but OSError would end its loop, or leave a request without an answer.
        for lacking in LIBSYSTEM_CALLS:
            with self.subTest(lacking=lacking):
                library = SimpleNamespace(
                    **{name: mock.Mock() for name in LIBSYSTEM_CALLS if name != lacking}
                )

                with libsystem_replaced_by(library):
                    counters = read_memory_counters()

                self.assert_only_the_process_counters_are_given(counters)

    def test_cannot_ask_the_kernel_when_libsystem_lacks_a_call(self) -> None:
        library = SimpleNamespace(mach_host_self=mock.Mock())

        with libsystem_replaced_by(library), self.assertRaises(OSError):
            read_vm_statistics()

    def assert_only_the_process_counters_are_given(self, counters: MemoryCounters) -> None:
        self.assertIsNone(counters.host_swap_ins)
        self.assertIsNone(counters.host_decompressions)
        self.assertIsNotNone(counters.process_page_ins)
        self.assertIsNotNone(counters.process_minor_faults)


@unittest.skipUnless(sys.platform == "darwin", "only a Mac counts the memory that it swaps in")
class SystemMemoryCountersTest(unittest.TestCase):
    def test_the_structure_that_the_kernel_fills_is_the_size_of_revision_one(self) -> None:
        # The kernel writes the integers that the call is given, and the call is given what the
        # structure holds: this is what makes the layout the header's, and the counters read right.
        # 152 bytes are the 38 integers of HOST_VM_INFO64_REV1_COUNT in <mach/host_info.h>, which
        # end where swapped_count begins.
        self.assertEqual(ctypes.sizeof(VmStatistics64), 152)

    def test_gives_the_four_counters_and_none_goes_down_between_two_readings(self) -> None:
        first = read_memory_counters()
        second = read_memory_counters()

        self.assertEqual(len(first.given()), 4)
        self.assertEqual(len(second.since(first).given()), 4)

    def test_the_process_minor_faults_follow_the_pages_that_the_process_uses_for_the_first_time(
        self,
    ) -> None:
        page_bytes = mmap.PAGESIZE
        pages = 256
        memory = mmap.mmap(-1, pages * page_bytes)
        self.addCleanup(memory.close)
        before = read_memory_counters()

        for page in range(pages):
            memory[page * page_bytes] = 1
        brought_back = read_memory_counters().since(before)

        self.assertIsNotNone(brought_back.process_minor_faults)
        assert brought_back.process_minor_faults is not None
        self.assertGreaterEqual(brought_back.process_minor_faults, pages)


@contextlib.contextmanager
def libsystem_replaced_by(library: SimpleNamespace) -> Iterator[None]:
    """Makes the module look its calls up in the library given, on a Mac that has them.

    ctypes raises AttributeError for a symbol that a library lacks, which a namespace without the
    attribute does too. The lookup is cached for good, so it starts afresh and leaves afresh.
    """
    memory._find_host.cache_clear()
    try:
        with (
            mock.patch.object(sys, "platform", "darwin"),
            mock.patch.object(ctypes, "CDLL", return_value=library),
        ):
            yield
    finally:
        memory._find_host.cache_clear()


def make_statistics(**counters: int) -> VmStatistics64:
    statistics = VmStatistics64()
    for name, value in counters.items():
        setattr(statistics, name, value)
    return statistics


def answer(statistics: VmStatistics64) -> Callable[[], VmStatisticsReading]:
    """A kernel that fills the structure up to revision 1, with the statistics given."""
    return lambda: VmStatisticsReading(KERN_SUCCESS, VM_STATISTICS64_REV1_COUNT, statistics)


if __name__ == "__main__":
    unittest.main()
