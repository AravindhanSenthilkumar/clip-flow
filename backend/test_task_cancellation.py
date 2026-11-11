import unittest
from unittest.mock import patch

from backend import app as clipflow_app


class TaskCancellationTests(unittest.TestCase):
    def test_cancel_marks_pending_progress_and_prevents_ffmpeg_start(self) -> None:
        progress_id = "a" * 32
        with (
            patch.dict(clipflow_app._task_cancellations, {}, clear=True),
            patch.dict(clipflow_app._progress, {}, clear=True),
            patch("backend.app.subprocess.Popen") as popen,
        ):
            clipflow_app._cancel_task(progress_id)

            with self.assertRaises(clipflow_app.TaskCancelled):
                clipflow_app._run_ffmpeg(["ffmpeg", "-i", "source.mp4", "output.webm"], 5, progress_id, 50)

            popen.assert_not_called()
            self.assertEqual(
                clipflow_app._progress[progress_id],
                {"percent": 100, "stage": "Canceled", "status": "canceled"},
            )

    def test_cancel_terminates_an_active_ffmpeg_process(self) -> None:
        progress_id = "b" * 32

        class ActiveProcess:
            terminated = False

            def poll(self) -> None:
                return None

            def terminate(self) -> None:
                self.terminated = True

        process = ActiveProcess()
        with (
            patch.dict(clipflow_app._task_cancellations, {}, clear=True),
            patch.dict(clipflow_app._progress, {}, clear=True),
            patch.dict(clipflow_app._active_processes, {progress_id: process}, clear=True),
        ):
            clipflow_app._cancel_task(progress_id)

            self.assertTrue(process.terminated)
            self.assertEqual(clipflow_app._progress[progress_id]["status"], "canceled")


if __name__ == "__main__":
    unittest.main()
