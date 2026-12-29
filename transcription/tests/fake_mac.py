"""The Mac that the tests of the engine and of the command line fake."""

# What the Mac of the tests, an M4 Pro of 24 GiB, tells mx.device_info() that it lets MLX wire. Its
# memory is more, so that a limit read from the wrong key would let more through.
MACS_LIMIT_BYTES = 19_069_665_280
MAC_DEVICE_INFO = {
    "max_recommended_working_set_size": MACS_LIMIT_BYTES,
    "memory_size": 25_769_803_776,
}
# What the engine says when that Mac is asked to wire 20 GiB, which is more than it lets MLX wire.
REFUSAL_OF_20_GIB = (
    "20.00 GiB (21474836480 bytes) is more than the 17.76 GiB (19069665280 bytes) "
    "that this Mac lets MLX wire"
)
