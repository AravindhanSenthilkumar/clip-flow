import subprocess

def convert_webm_to_mp4(input_file, output_file):
    """
    Converts a WebM video to MP4 with visually lossless quality.
    """
    # -c:v libx264: Uses the H.264 video codec
    # -crf 18: Visually lossless quality (0 is mathematically lossless but creates massive files, 18-23 is standard)
    # -preset slow: Provides better compression efficiency
    # -c:a aac -b:a 192k: Encodes audio to high-quality AAC
    command = [
        'ffmpeg',
        '-i', input_file,
        '-c:v', 'libx264',
        '-crf', '18',
        '-preset', 'slow',
        '-c:a', 'aac',
        '-b:a', '192k',
        output_file
    ]
    
    try:
        print(f"Converting '{input_file}' to '{output_file}'...")
        # check=True raises an exception if the FFmpeg process fails
        subprocess.run(command, check=True)
        print("Conversion completed successfully!")
    except subprocess.CalledProcessError as e:
        print(f"FFmpeg failed with error: {e}")
    except FileNotFoundError:
        print("Error: FFmpeg is not installed or not in your system's PATH.")

if __name__ == "__main__":
    # Replace with your actual file names
    input_path = "youtube_shorts_output.webm"
    output_path = "youtube_shorts_output.mp4"

    convert_webm_to_mp4(input_path, output_path)