import unittest
from unittest.mock import patch

import public_check


class PublicCheckTests(unittest.TestCase):
    @patch("public_check.HTTPSConnection")
    def test_only_accepts_small_healthy_response(self, connect):
        conn = connect.return_value
        response = conn.getresponse.return_value
        response.status = 200
        for body, expected in [
            (b'{"status":"ok"}', True),
            (b'{"status":"ok"}' + b" " * 1024, False),
            (b'{"status":"unhealthy"}', False),
            (b'[]', False),
            (b'invalid', False),
        ]:
            response.read.return_value = body
            self.assertEqual(public_check.site_ok(), expected)
            response.read.assert_called_with(1025)

    @patch("public_check.HTTPSConnection")
    def test_redirect_is_terminal(self, connect):
        conn = connect.return_value
        conn.getresponse.return_value.status = 302
        self.assertFalse(public_check.site_ok())
        connect.assert_called_once_with("flyraudah.com.ng", timeout=12)
        self.assertEqual(conn.request.call_count, 1)
        conn.close.assert_called_once()

    @patch("public_check.subprocess.run")
    @patch("public_check.HTTPSConnection")
    def test_checks_both_even_on_failure(self, connect, run):
        run.return_value.returncode = 0
        connect.return_value.request.side_effect = TimeoutError
        self.assertEqual(public_check.main(), 1)
        run.assert_called_once()
        connect.return_value.request.side_effect = None
        response = connect.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"status":"ok"}'
        run.return_value.returncode = 1
        self.assertEqual(public_check.main(), 1)
        run.return_value.returncode = 0
        self.assertEqual(public_check.main(), 0)
