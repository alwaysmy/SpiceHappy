# SPDX-FileCopyrightText: © 2026 Joe T. Sylve, Ph.D. <joe.sylve@gmail.com>
#
# SPDX-License-Identifier: AGPL-3.0-or-later

"""Boundary regression tests for ``_split_block`` on LF-only source lines.

An LF-only source line has no carriage return to mark its end, so the whole
line boundary decision rests on the padding sentinel and on bytes 62-63:

* f=57..61 — the `` $jbs$`` sentinel is clipped at the payload boundary; only
  its first ``n`` bytes survive, the rest is overwritten by padding.
* f=62 — the sentinel starts in byte 62 (byte 63 stays null), so the payload
  holds no sentinel byte at all.
* f=63 — content byte in 62, null pad in 63: no sentinel, no ``$+`` marker.
* f=64 — content fills both bytes 62 and 63: again no sentinel, no marker.

Upstream v3.0.3 mis-splits f=61/f=62 (glues the next line on) and f=63/f=64
(glues the next block on, since only ``$+`` marked overflow).  A naive fix
that trims any sentinel-prefix suffix also truncates genuine content that
happens to end with `` $`` / `` $j``, hence the byte-62 cribs below.
"""

from __future__ import annotations

import io

import pytest

from spice_crypt.pspice.decrypt import PSpiceFileParser, _split_block

PAD_SENTINEL = b" $jbs$"


def _block(payload: bytes, b62: int = 0x00, b63: int = 0x00) -> bytes:
    """Assemble a 64-byte decrypted block from its 62-byte payload + tail bytes."""
    assert len(payload) == 62
    return payload + bytes([b62, b63])


def _padded_final_block(content: bytes) -> bytes:
    """Encode the final block of a sentinel-padded LF-only line (f < 62).

    The encoder writes the sentinel immediately after the content, clips it at
    the 62-byte payload boundary, fills the rest of the payload with random
    bytes and leaves byte 63 null.  For f <= 56 the whole sentinel fits in the
    payload; for f=57..61 one sentinel byte survives in byte 62.
    """
    assert len(content) <= 62
    data = content + PAD_SENTINEL
    payload = data[:62].ljust(62, b"A")
    b62 = data[62] if len(data) > 62 else ord("A")
    return payload + bytes([b62, 0x00])


class TestLFOnlyLineBoundaries:
    """Payload layouts that end an LF-only line at the 62/63/64-byte boundary."""

    @pytest.mark.parametrize("total", [57, 60])
    def test_truncated_sentinel_within_payload(self, total):
        # Sanity: the sentinel prefix is fully inside the payload and the next
        # sentinel byte sits in byte 62 — the plain crib case.
        content = b"R" * total
        assert _split_block(_padded_final_block(content)) == (content, True)

    @pytest.mark.parametrize("fill", [ord("$"), ord("F")], ids=["sentinel-byte", "fill-byte"])
    def test_f61_only_sentinel_first_byte_in_payload(self, fill):
        # 61 content bytes: only the sentinel's leading space fits in byte 61;
        # byte 62 is either the next sentinel byte or random fill.  Both encoder
        # variants must be recognised as the line end (v3.0.3 reported overflow).
        content = b"R" * 61
        assert _split_block(_block(content + b" ", fill)) == (content, True)

    def test_f62_sentinel_first_byte_in_byte_62(self):
        # 62 content bytes: the sentinel starts in byte 62; the payload carries
        # no sentinel byte at all, so only the absent ``$+`` marker proves the
        # line ends here (v3.0.3 glued the next block on).
        content = b"R" * 62
        assert _split_block(_block(content, ord(" "), 0x00)) == (content, True)

    def test_f63_content_byte_in_byte_62(self):
        # 63 content bytes: byte 62 is content, byte 63 is the null pad — the
        # line fills the block without a ``$+`` marker or any padding.
        content = b"R" * 62 + b"5"
        assert _split_block(_block(content[:62], content[62], 0x00)) == (content, True)

    def test_f64_content_fills_bytes_62_and_63(self):
        # 64 content bytes: both tail bytes are content, so the block cannot
        # carry a marker or a null pad.
        content = b"R" * 62 + b"56"
        assert _split_block(content) == (content, True)


class TestOverflowMarker:
    """``$+`` in bytes 62-63 always wins: the line continues in the next block."""

    def test_overflow_after_payload_ending_in_space(self):
        # A payload tail that looks like a one-byte sentinel prefix must NOT be
        # trimmed when ``$+`` marks a continuation block.
        payload = b"R" * 61 + b" "
        assert _split_block(_block(payload, ord("$"), ord("+"))) == (payload, False)

    def test_overflow_after_sentinel_prefix_fragment(self):
        # Same for a longer clipped-sentinel-looking tail.
        payload = b"R" * 58 + b" $jb"
        assert _split_block(_block(payload, ord("$"), ord("+"))) == (payload, False)


class TestCarriageReturnAcrossBoundary:
    """CRLF sources: the CR terminator can land in byte 62 or byte 63."""

    def test_cr_in_byte_62(self):
        content = b"A" * 62
        assert _split_block(_block(content, ord("\r"), 0x00)) == (content + b"\r", True)

    def test_cr_in_byte_63(self):
        content = b"A" * 62 + b"1"
        assert _split_block(_block(b"A" * 62, ord("1"), ord("\r"))) == (content + b"\r", True)


class TestSentinelPrefixFalsePositives:
    """62-byte content that merely ends with a sentinel prefix must survive."""

    def test_content_ends_with_space_dollar(self):
        # Without a byte-62 crib this is trimmed as if `` $jbs$`` padding began
        # at byte 60, silently dropping the last two content bytes.
        content = b"A" * 60 + b" $"
        assert _split_block(_block(content, ord(" "), 0x00)) == (content, True)

    def test_content_ends_with_space_dollar_j(self):
        content = b"A" * 59 + b" $j"
        assert _split_block(_block(content, ord(" "), 0x00)) == (content, True)


class TestLFOnlyRoundTrip:
    """End-to-end decryption of an LF-only library holding 62/63/64-byte lines."""

    @staticmethod
    def _line(prefix: bytes, total: int) -> bytes:
        """Build a source line of exactly *total* bytes starting with *prefix*."""
        assert len(prefix) <= total
        return prefix + b"x" * (total - len(prefix))

    @classmethod
    def _encrypt_fixture(cls, lines: list[bytes]) -> str:
        """Encode LF-only *lines* the way PSpiceEnc would and wrap the markers.

        Lines of 63/64 bytes fill the final block with content and carry no
        padding; shorter lines are sentinel-padded; longer lines spill into
        ``$+`` overflow blocks first.
        """
        from spice_crypt.pspice.des import PSpiceDES
        from spice_crypt.pspice.keys import derive_keys

        short_key, _ = derive_keys(0, "", None)
        cipher = PSpiceDES()
        cipher.set_key(short_key)

        def final_block(data: bytes) -> bytes:
            if len(data) == 64:
                return data
            if len(data) == 63:
                return data + b"\x00"
            return _padded_final_block(data)

        blocks = [b"H" * 64]  # encrypted header block (skipped by the parser)
        for line in lines:
            data = line
            while len(data) > 64:
                blocks.append(data[:62] + b"$+")  # overflow marker
                data = data[62:]
            blocks.append(final_block(data))

        hex_lines = [cipher.process_block(b, decrypt=False).hex() for b in blocks]
        return "$CDNENCSTART\r\n" + "\r\n".join(hex_lines) + "\r\n$CDNENCFINISH\r\n"

    def test_roundtrip_lines_at_every_boundary(self):
        lines = [
            self._line(b"R55 ", 55),  # full sentinel inside the payload
            self._line(b"R57 ", 57),  # five-byte clipped sentinel
            self._line(b"R60 ", 60),  # two-byte clipped sentinel
            self._line(b"R61 ", 61),  # one-byte clipped sentinel (f=61 bug)
            self._line(b"R62 ", 62),  # sentinel starts at byte 62 (f=62 bug)
            self._line(b"R63 ", 63),  # content byte in byte 62 (f=63 loss)
            self._line(b"R64 ", 64),  # content fills 62-63 (f=64 loss)
            self._line(b"XLONG ", 130),  # overflow block(s) + padded final
            b".ENDS",
        ]
        assert [len(line) for line in lines] == [55, 57, 60, 61, 62, 63, 64, 130, 5]

        fixture = self._encrypt_fixture(lines)
        chunks = list(PSpiceFileParser(io.StringIO(fixture)).decrypt_stream())
        out = b"".join(chunks).decode()

        # Exact reconstruction: every line keeps its length, including the
        # f=63/f=64 lines whose last 1-2 bytes the truncated variants dropped.
        assert out == "".join(line.decode() + "\n" for line in lines)
