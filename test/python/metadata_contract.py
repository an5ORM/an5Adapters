"""Unit tests for AN5 Python adapter contract_version checking."""

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from base.metadata import (  # noqa: E402
    SUPPORTED_CONTRACT_MAJOR,
    assert_compatible_contract_version,
    set_adapter_metadata,
)


class MetadataContractVersionTest(unittest.TestCase):
    def test_accepts_compatible_and_legacy(self):
        self.assertEqual(SUPPORTED_CONTRACT_MAJOR, 1)
        assert_compatible_contract_version(None)
        assert_compatible_contract_version("")
        assert_compatible_contract_version("1.0.0")
        assert_compatible_contract_version("1.5.2")
        set_adapter_metadata({"contract_version": "1.0.0", "model_to_table": {}})

    def test_rejects_incompatible_major_or_invalid(self):
        with self.assertRaisesRegex(ValueError, "Incompatible AN5 contract_version '2.0.0'"):
            set_adapter_metadata({"contract_version": "2.0.0", "model_to_table": {}})
        with self.assertRaisesRegex(ValueError, "Invalid AN5 contract_version 'bad'"):
            set_adapter_metadata({"contract_version": "bad", "model_to_table": {}})
        with self.assertRaisesRegex(ValueError, "Invalid AN5 contract_version ' 1.0.0 '"):
            assert_compatible_contract_version(" 1.0.0 ")
        with self.assertRaisesRegex(ValueError, "Invalid AN5 contract_version"):
            assert_compatible_contract_version(123)


if __name__ == "__main__":
    unittest.main()
