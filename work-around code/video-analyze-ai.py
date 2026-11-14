import os
import subprocess
from google import genai

def generate_metadata(video_path: str):
    grid_path = "./storyboard_grid.jpg"
    
    print("1. Generating storyboard grid...")
    probe = subprocess.run(
        [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            video_path,
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    try:
        duration = float(probe.stdout.strip())
    except ValueError as error:
        raise ValueError("FFprobe did not return a valid video duration.") from error

    max_grid_frames = 12 * 10
    frame_rate = min(2.0, (max_grid_frames - 1) / duration)
    
    ffmpeg_cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-i", video_path,
        "-vf", f"fps={frame_rate:.8f},scale=512:288,tile=12x10",
        "-frames:v", "1",
        "-q:v", "2",
        grid_path
    ]
    subprocess.run(ffmpeg_cmd, check=True)
    
    # Initialize Gemini Client
    client = genai.Client(api_key="AQ.Ab8RN6K6WSOQcNxBaEogZvo5hUc7tDM7pHEKlep8ybdfjfV57g") 
    
    prompt = f"""
    You are an expert short-form video strategist analyzing gaming footage for YouTube Shorts and Instagram Reels. 
    The attached image is a storyboard grid. The video is {duration:.1f} seconds long.
    
    Provide the following exactly in this format:
    
    TITLE: <best, most click-worthy YouTube title under 60 characters with an emoji and #gta6>
    DESCRIPTION: <A compelling, well-spaced 150-180 word description: ~50 words opening hook, ~50-60 words bullet points, CTA, and 8-12 SEO hashtags on the final line, with emojis>
    TAGS: <25 highly relevant YouTube SEO tags, comma-separated>
    CAPTION: <An engaging, well-spaced 150-180 word Instagram Reels caption: ~50 words opening hook, ~50-60 words bullet points, CTA, and 8-12 SEO hashtags on the final line, with emojis>
    """
    
    print("2. Uploading image and asking Gemini to generate metadata...")
    uploaded_file = client.files.upload(file=grid_path)
    response = client.models.generate_content(
        model="gemini-3.5-flash-lite", 
        contents=[uploaded_file, prompt]
    )
    
    full_text = response.text.strip()
    print("\n=== AI Response ===")
    print(full_text)
    
    # Clean up temporary grid file
    client.files.delete(name=uploaded_file.name)
    if os.path.exists(grid_path):
        os.remove(grid_path)

if __name__ == "__main__":
    my_video_path = "test.mkv" 
    
    if os.path.exists(my_video_path):
        generate_metadata(my_video_path)
    else:
        print(f"File not found: {my_video_path}")