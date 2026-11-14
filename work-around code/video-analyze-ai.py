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
    You are the world's foremost Grand Theft Auto VI (GTA 6 / Grand Theft Auto 6) gameplay expert, master gaming strategist, and viral short-form copywriter. You are analyzing actual GTA 6 GAMEPLAY video footage captured from the game.
    
    The attached image is a storyboard grid showing consecutive frames from the gameplay clip. The video is {duration:.1f} seconds long.
    
    GAMEPLAY ANALYSIS RULES:
    - Inspect the storyboard frames to identify the EXACT gameplay action: pursuits, VCPD escapes, shootouts, heists, drifting, stunts, weapon swaps, or open-world exploration.
    - Title, description, tags, and caption MUST specifically describe the gameplay action and events visible in the clip like a seasoned pro gamer!
    
    Provide the following exactly in this format:
    
    TITLE: <attention-grabbing, viral YouTube title under 60 characters describing the gameplay with an emoji and ending strictly with #gta6>
    DESCRIPTION: <A compelling, well-spaced 150-180 word description breaking down the gameplay: ~50 words opening hook with emojis, ~50-60 words bullet points of play-by-play gameplay highlights with emojis, engaging gameplay question + CTA, and 8-12 top GTA 6 SEO hashtags on the final line>
    TAGS: <25 highly relevant GTA 6 gameplay SEO tags, comma-separated, without '#'>
    CAPTION: <An engaging, well-spaced 150-180 word Instagram Reels caption: ~50 words opening hook with emojis, ~50-60 words bullet points of gameplay takeaways with emojis, interactive community question + CTA, and 8-12 top GTA 6 Reels hashtags on the final line>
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