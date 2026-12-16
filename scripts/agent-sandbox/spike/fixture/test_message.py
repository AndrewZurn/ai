from pathlib import Path
import unittest


class WorkspaceTest(unittest.TestCase):
    def test_transferred_edit(self):
        message = Path(__file__).with_name("message.txt")
        self.assertEqual(message.read_text().strip(), "uncommitted-spike")
