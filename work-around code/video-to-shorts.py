import os
import json
import shutil
import tempfile
import subprocess
import time
from pathlib import Path
import yt_dlp


# ==================================================
# CONFIGURATION
# ==================================================

WIDTH = 1080
HEIGHT = 1920

OUTPUT_VIDEO = "youtube_shorts_output.webm"

# Logo configuration
LOGO_PATH = "logo.png"  # Ensure this image is in the same folder as the script
LOGO_WIDTH = 150        # Width of the logo in pixels
LOGO_X_PADDING = 40     # Distance from left edge
LOGO_Y_PADDING = 40     # Distance from top edge

# crop = Fill portrait screen
# fit   = Preserve complete video with black background
RESIZE_MODE = "crop"

# VP9 quality
VP9_CRF = "33"

# Audio bitrate
AUDIO_BITRATE = "128k"


# ==================================================
# CHECK DEPENDENCIES
# ==================================================

def check_dependencies():

    required = ["ffmpeg", "ffprobe", "deno"]

    for program in required:
        if not shutil.which(program):
            raise RuntimeError(
                f"{program} not found. "
                "Install using Homebrew (or your system's package manager)."
            )

    print("Dependencies verified successfully.")


# ==================================================
# UTILITY FUNCTIONS
# ==================================================

def format_time(seconds):
    seconds = max(0, int(seconds))
    hours = seconds // 3600
    minutes = (seconds % 3600) // 60
    seconds = seconds % 60
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}"

def get_ordinal(n):
    if 11 <= (n % 100) <= 13:
        return f"{n}th"
    return f"{n}" + ["th", "st", "nd", "rd", "th"][min(n % 10, 4)]


# ==================================================
# DOWNLOAD YOUTUBE VIDEO
# ==================================================

def download_video(url, download_folder):

    print("\n====================================")
    print("DOWNLOADING YOUTUBE VIDEO")
    print("====================================")

    options = {
        "format": "bv*+ba/b",
        "outtmpl": os.path.join(download_folder, "source.%(ext)s"),
        "merge_output_format": "mkv",
        "noplaylist": True,
        
        # --- BOT DETECTION BYPASS ---
        # Change "chrome" to "safari", "firefox", "edge", or "brave" depending on your main browser
        "cookiesfrombrowser": ("chrome", ), 
        
        "js_runtimes": {"deno": {}},
        "remote_components": ["ejs:github"],
        "retries": 5,
        "fragment_retries": 5,
    }

    with yt_dlp.YoutubeDL(options) as ydl:
        ydl.download([url])

    downloaded_files = [
        file for file in Path(download_folder).glob("source.*")
        if file.is_file() and file.suffix.lower() not in [".part", ".ytdl"]
    ]

    if not downloaded_files:
        raise FileNotFoundError("YouTube video download failed!")

    input_file = max(downloaded_files, key=lambda file: file.stat().st_size)
    print(f"\nDownload completed: {input_file.name}")

    return str(input_file)


# ==================================================
# GET VIDEO INFORMATION
# ==================================================

def get_video_info(input_file):

    command = [
        "ffprobe",
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries",
        "stream=width,height,duration,avg_frame_rate,color_range,color_space,color_transfer,color_primaries",
        "-show_entries",
        "format=duration",
        "-of", "json",
        input_file
    ]

    result = subprocess.run(command, capture_output=True, text=True, check=True)
    info = json.loads(result.stdout)

    if not info.get("streams"):
        raise RuntimeError("No video stream found!")

    video = info["streams"][0]
    duration = float(video.get("duration") or info.get("format", {}).get("duration"))

    print("\nOriginal video information:")
    print(f"Resolution: {video.get('width')} x {video.get('height')}")
    print(f"Duration: {duration:.2f} seconds")

    return video, duration


# ==================================================
# BUILD VIDEO FILTER
# ==================================================

def get_video_filter():

    if RESIZE_MODE == "crop":
        return (
            f"scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=increase:flags=lanczos,"
            f"crop={WIDTH}:{HEIGHT},setsar=1"
        )
    elif RESIZE_MODE == "fit":
        return (
            f"scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=decrease:flags=lanczos,"
            f"pad={WIDTH}:{HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1"
        )

    raise ValueError("Invalid RESIZE_MODE!")


# ==================================================
# CONVERT VIDEO (WITH LOGO AND LIVE PROGRESS)
# ==================================================

def convert_video(input_file):

    print("\n====================================")
    print("STARTING VIDEO CONVERSION")
    print("====================================")

    video_info, duration = get_video_info(input_file)
    base_video_filter = get_video_filter()
    
    # Check if logo exists
    has_logo = os.path.isfile(LOGO_PATH)
    if has_logo:
        print(f"Logo detected: {LOGO_PATH}. Applying to top-left corner.")
    else:
        print(f"No logo found at '{LOGO_PATH}'. Proceeding without logo.")

    color_mapping = {
        "color_primaries": "-color_primaries",
        "color_transfer": "-color_trc",
        "color_space": "-colorspace",
        "color_range": "-color_range",
    }

    color_options = []
    for key, ffmpeg_option in color_mapping.items():
        value = video_info.get(key)
        if value and value != "unknown":
            color_options.extend([ffmpeg_option, value])

    command = [
        "ffmpeg",
        "-hide_banner",
        "-y",
        "-i", input_file
    ]
    
    if has_logo:
        command.extend(["-i", LOGO_PATH])
        
        # Complex filter chain: added format=rgba and format=auto to preserve PNG colors
        filter_complex = (
            f"[0:v]{base_video_filter}[bg];"
            f"[1:v]format=rgba,scale={LOGO_WIDTH}:-1[logo];"
            f"[bg][logo]overlay={LOGO_X_PADDING}:{LOGO_Y_PADDING}:format=auto[outv]"
        )
        
        command.extend([
            "-filter_complex", filter_complex,
            "-map", "[outv]",
            "-map", "0:a:0?"
        ])
    else:
        command.extend([
            "-vf", base_video_filter,
            "-map", "0:v:0",
            "-map", "0:a:0?"
        ])

    command.extend([
        "-c:v", "libvpx-vp9",
        "-deadline", "realtime",
        "-cpu-used", "8",
        "-row-mt", "1",
        "-threads", "0",
        "-crf", VP9_CRF,
        "-b:v", "0",
        "-pix_fmt", "yuv420p",
        *color_options,
        "-c:a", "libopus",
        "-b:a", AUDIO_BITRATE,
        "-progress", "pipe:1",
        "-nostats",
        "-f", "webm",
        OUTPUT_VIDEO
    ])

    print("\nExport progress:\n")

    start_time = time.time()
    last_progress = -1

    process = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1
    )

    try:
        for line in process.stdout:
            line = line.strip()
            if line.startswith("out_time_us="):
                try:
                    output_microseconds = int(line.split("=")[1])
                    processed_seconds = output_microseconds / 1_000_000
                    percentage = min(100, (processed_seconds / duration) * 100)

                    if int(percentage) != last_progress:
                        elapsed = time.time() - start_time
                        if percentage > 0:
                            estimated_total = elapsed * 100 / percentage
                            remaining = max(0, estimated_total - elapsed)
                        else:
                            remaining = 0

                        bar_length = 30
                        filled = int(bar_length * percentage / 100)
                        progress_bar = "█" * filled + "░" * (bar_length - filled)

                        print(
                            f"\r[{progress_bar}] {percentage:6.2f}% | "
                            f"Elapsed: {format_time(elapsed)} | Remaining: {format_time(remaining)}",
                            end="", flush=True
                        )
                        last_progress = int(percentage)
                except (ValueError, ZeroDivisionError):
                    pass

        return_code = process.wait()
        if return_code != 0:
            error_output = process.stderr.read()
            raise RuntimeError(f"FFmpeg failed:\n{error_output}")

        print(f"\r[{'█' * 30}] 100.00% | Conversion completed!                         ")

    except Exception:
        process.kill()
        process.wait()
        raise
    finally:
        process.stdout.close()
        process.stderr.close()

    print("\nBase video conversion completed successfully.")


# ==================================================
# EXTRACT INDIVIDUAL SHORTS
# ==================================================

def extract_shorts():
    print("\n====================================")
    print("EXTRACT MULTIPLE SHORTS")
    print("====================================")

    try:
        num_shorts_input = input("\nHow many shorts do you want to make? ").strip()
        if not num_shorts_input:
            print("No input provided. Skipping short extraction.")
            return
            
        num_shorts = int(num_shorts_input)
    except ValueError:
        print("Invalid input. Skipping short extraction.")
        return

    if num_shorts <= 0:
        return

    for i in range(1, num_shorts + 1):
        ordinal_str = get_ordinal(i)
        
        try:
            start_sec = float(input(f"\nEnter {ordinal_str} short video start time (in seconds): ").strip())
            end_sec = float(input(f"Enter {ordinal_str} short video end time (in seconds): ").strip())
        except ValueError:
            print(f"Invalid time format for {ordinal_str} short. Skipping.")
            continue

        output_name = f"short_{i}.webm"
        print(f"Extracting {output_name}...")

        # Fast extraction without re-encoding
        extract_cmd = [
            "ffmpeg", "-hide_banner", "-y",
            "-ss", str(start_sec),
            "-to", str(end_sec),
            "-i", OUTPUT_VIDEO,
            "-c", "copy",
            output_name
        ]

        try:
            subprocess.run(extract_cmd, check=True, capture_output=True)
            print(f"Successfully saved {output_name}")
        except subprocess.CalledProcessError as e:
            print(f"Failed to extract {output_name}. FFmpeg Error: {e.stderr.decode('utf-8')}")


# ==================================================
# MAIN EXECUTION
# ==================================================

def main():

    print("\n========================================")
    print("       YOUTUBE SHORTS CONVERTER")
    print("========================================")

    check_dependencies()

    youtube_url = input("\nEnter YouTube video URL: ").strip()

    if not youtube_url:
        raise ValueError("YouTube URL cannot be empty!")

    with tempfile.TemporaryDirectory(prefix="youtube_converter_") as temp_folder:
        downloaded_video = download_video(youtube_url, temp_folder)
        convert_video(downloaded_video)

    print("\nTemporary downloaded video deleted.")
    
    # Trigger the extraction feature
    extract_shorts()
    
    print("\nProcess finished!")


# ==================================================
# PROGRAM ENTRY POINT
# ==================================================

if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nProcess cancelled by user.")
    except subprocess.CalledProcessError as error:
        print(f"\nFFmpeg error: {error}")
    except Exception as error:
        print(f"\nERROR: {error}")