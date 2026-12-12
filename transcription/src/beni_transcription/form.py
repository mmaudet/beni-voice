"""In-memory parsing of multipart/form-data request bodies."""

from typing import TYPE_CHECKING

from python_multipart.exceptions import FormParserError
from python_multipart.multipart import MultipartParser, parse_options_header

if TYPE_CHECKING:
    from python_multipart.multipart import MultipartCallbacks


class FormError(Exception):
    """The request body is not a usable multipart/form-data form."""


def parse_multipart_form(content_type: str | None, body: bytes) -> dict[str, bytes]:
    """Returns the value of each form field by name; a repeated name keeps its first value.

    Parts stay in memory: unlike the usual form helpers, nothing is ever spooled to disk.
    """
    mime_type, params = parse_options_header(content_type)
    boundary = params.get(b"boundary")
    if mime_type != b"multipart/form-data" or not boundary:
        raise FormError("the request body must be multipart/form-data")
    collector = _PartCollector()
    try:
        parser = MultipartParser(boundary, collector.callbacks())
        parser.write(body)
        parser.finalize()
    except FormParserError as error:
        raise FormError("the multipart/form-data body is malformed") from error
    return collector.fields


class _PartCollector:
    def __init__(self) -> None:
        self.fields: dict[str, bytes] = {}
        self._header_name = bytearray()
        self._header_value = bytearray()
        self._disposition = b""
        self._data = bytearray()

    def callbacks(self) -> MultipartCallbacks:
        return {
            "on_part_begin": self._on_part_begin,
            "on_header_field": self._on_header_field,
            "on_header_value": self._on_header_value,
            "on_header_end": self._on_header_end,
            "on_part_data": self._on_part_data,
            "on_part_end": self._on_part_end,
        }

    def _on_part_begin(self) -> None:
        self._disposition = b""
        self._data = bytearray()

    def _on_header_field(self, data: bytes, start: int, end: int) -> None:
        self._header_name += data[start:end]

    def _on_header_value(self, data: bytes, start: int, end: int) -> None:
        self._header_value += data[start:end]

    def _on_header_end(self) -> None:
        if self._header_name.lower() == b"content-disposition":
            self._disposition = bytes(self._header_value)
        self._header_name = bytearray()
        self._header_value = bytearray()

    def _on_part_data(self, data: bytes, start: int, end: int) -> None:
        self._data += data[start:end]

    def _on_part_end(self) -> None:
        _, params = parse_options_header(self._disposition)
        name = params.get(b"name")
        if name is not None:
            self.fields.setdefault(name.decode("utf-8", "replace"), bytes(self._data))
