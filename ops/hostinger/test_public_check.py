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

    @patch("public_check.HTTPSConnection")
    def test_alert_and_recovery_only_once_even_if_acknowledgement_lost(self, connect):
        import tempfile
        from pathlib import Path
        conn = connect.return_value
        result = conn.getresponse.return_value
        result.status = 202
        result.read.side_effect = [b'{}', b'{"id":"failure"}', b'{"id":"ok"}']
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/"status.json"
            cfg = {"from":"check@example.invalid", "to":"ops@example.invalid", "key":"fake"}
            for healthy, accepted in [(True,True), (False,False), (False,True),
                                      (False,True), (True,True), (True,True)]:
                self.assertEqual(public_check.transition(cfg,path,healthy),accepted)
            self.assertNotIn("fake",path.read_text())
            self.assertNotIn("example.invalid",path.read_text())
        calls = conn.request.call_args_list
        self.assertEqual(len(calls),3)
        keys = [call.kwargs["headers"]["Idempotency-Key"] for call in calls]
        self.assertEqual(keys[0],keys[1])
        self.assertNotEqual(keys[1],keys[2])
        self.assertIn("recovered",calls[-1].kwargs["body"])

    @patch("public_check.HTTPSConnection")
    def test_alert_redirect_is_not_followed(self, connect):
        conn = connect.return_value
        conn.getresponse.return_value.status = 302
        self.assertFalse(public_check.notify(dict(key="fake",to="team",**{"from":"monitor"}),"test","test"))
        conn.request.assert_called_once()
        conn.close.assert_called_once()
