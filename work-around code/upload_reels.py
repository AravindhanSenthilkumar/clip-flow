#!/usr/bin/env python3
"""
Instagram Reels Auto-Uploader
Uploads a local video to Cloudinary, then publishes it as an Instagram Reel
via the official Meta Instagram Graph API.
"""

import os
import sys
import time
import argparse
import subprocess
import requests
import cloudinary
import cloudinary.uploader

# ==============================================================================
# Configuration & Credentials (Directly Embedded)
# ==============================================================================
CLOUDINARY_CONFIG = {
    "cloud_name": "mpjwfoqe",
    "api_key": "276118829282542",
    "api_secret": "NAeF3mvNV-WqVc3np4y4Ykysj_0",
    "secure": True
}

INSTAGRAM_CONFIG = {
    "account_id": "17841423943175657",
    "access_token": "EABClfJaWds0BS4ex1hdjJTFNjGdvehFZAFEZBXiDhAeiRVMEqUCYP6cO7ZA5iXQ0YWtCr0HqoTBmZCABlBucl9TCgfza57dlGZA9SDjtFywyuvXmyKdi10okeVoz5PeJl3EmJ1swB3E4pRoVJx9Hi61IqDqZByxOYZCl3YwsZAAd8ZBKJgNbAxZBZA8G7QUufVe6hy7qECAQ9uX80kdMsiafXUjRAkN6iVt1m80IBW3PswGV3FlOgILdQZDZD",
    "api_version": "v21.0"
}

BASE_GRAPH_URL = f"https://graph.facebook.com/{INSTAGRAM_CONFIG['api_version']}"


# ==============================================================================
# Helper: Format / Transcode Video (if needed)
# ==============================================================================
def ensure_instagram_compatible_video(input_path: str) -> str:
    """
    Checks if video is in .mp4 (H.264/AAC). If it is WebM or uses different
    codecs, transcode it using ffmpeg so Instagram doesn't reject it.
    """
    if not os.path.exists(input_path):
        raise FileNotFoundError(f"Input video not found: {input_path}")

    # Check file extension
    base, ext = os.path.splitext(input_path)
    if ext.lower() == ".mp4":
        # Check if already compatible using ffprobe
        try:
            probe = subprocess.run(
                ["ffprobe", "-v", "error", "-select_streams", "v:0",
                 "-show_entries", "stream=codec_name", "-of", "default=noprint_wrappers=1:nokey=1", input_path],
                capture_output=True, text=True, check=True
            )
            codec = probe.stdout.strip()
            if codec in ["h264", "hevc"]:
                return input_path
        except Exception:
            return input_path

    # Convert to standard MP4 (H.264 + AAC)
    output_path = f"{base}_converted.mp4"
    print(f"🔄 Converting {os.path.basename(input_path)} to Instagram-compliant MP4 (H.264 + AAC)...")
    cmd = [
        "ffmpeg", "-y", "-i", input_path,
        "-c:v", "libx264", "-preset", "fast", "-crf", "22", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
        output_path
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(f"✅ Converted successfully: {output_path}")
    return output_path


# ==============================================================================
# Step 1: Upload to Cloudinary
# ==============================================================================
def upload_to_cloudinary(video_path: str) -> str:
    """Uploads a video to Cloudinary and returns its secure public HTTPS URL."""
    cloudinary.config(**CLOUDINARY_CONFIG)
    print(f"\n[1/4] ☁️ Uploading video to Cloudinary ({os.path.basename(video_path)})...")
    
    response = cloudinary.uploader.upload_large(
        video_path,
        resource_type="video",
        folder="instagram_reels"
    )
    url = response.get("secure_url")
    if not url:
        raise RuntimeError(f"Cloudinary upload failed: {response}")
    print(f"      ✅ Public Video URL: {url}")
    return url


# ==============================================================================
# Step 2: Create Instagram Reel Media Container
# ==============================================================================
def create_reel_container(video_url: str, caption: str, share_to_feed: bool = True) -> str:
    """Creates a Reel container via Instagram Graph API and returns container ID."""
    print(f"\n[2/4] 📦 Creating Instagram Reel container...")
    endpoint = f"{BASE_GRAPH_URL}/{INSTAGRAM_CONFIG['account_id']}/media"
    payload = {
        "media_type": "REELS",
        "video_url": video_url,
        "caption": caption,
        "share_to_feed": "true" if share_to_feed else "false",
        "access_token": INSTAGRAM_CONFIG["access_token"]
    }
    
    resp = requests.post(endpoint, data=payload).json()
    if "id" not in resp:
        raise RuntimeError(f"Failed to create Reel container: {resp}")
        
    container_id = resp["id"]
    print(f"      ✅ Container Created: {container_id}")
    return container_id


# ==============================================================================
# Step 3: Wait for Instagram to Process Video
# ==============================================================================
def wait_for_processing(container_id: str, timeout_seconds: int = 180) -> bool:
    """Polls the container status until Instagram finishes transcoding."""
    print(f"\n[3/4] ⏳ Waiting for Instagram to process the video...")
    endpoint = f"{BASE_GRAPH_URL}/{container_id}"
    params = {
        "fields": "status_code,status",
        "access_token": INSTAGRAM_CONFIG["access_token"]
    }
    
    start_time = time.time()
    attempt = 1
    while time.time() - start_time < timeout_seconds:
        time.sleep(5)
        resp = requests.get(endpoint, params=params).json()
        status_code = resp.get("status_code")
        print(f"      [Check #{attempt}] Status: {status_code}")
        
        if status_code == "FINISHED":
            print(f"      ✅ Instagram video processing finished!")
            return True
        elif status_code == "ERROR":
            raise RuntimeError(f"Instagram processing error: {resp}")
        elif status_code == "EXPIRED":
            raise RuntimeError("Instagram container expired.")
            
        attempt += 1
        
    raise TimeoutError("Timed out waiting for Instagram video processing.")


# ==============================================================================
# Step 4: Publish Reel
# ==============================================================================
def publish_reel(container_id: str) -> dict:
    """Publishes the processed container to Instagram and returns media details."""
    print(f"\n[4/4] 📢 Publishing Reel to Instagram...")
    endpoint = f"{BASE_GRAPH_URL}/{INSTAGRAM_CONFIG['account_id']}/media_publish"
    payload = {
        "creation_id": container_id,
        "access_token": INSTAGRAM_CONFIG["access_token"]
    }
    
    resp = requests.post(endpoint, data=payload).json()
    if "id" not in resp:
        raise RuntimeError(f"Failed to publish Reel: {resp}")
        
    media_id = resp["id"]
    print(f"      ✅ Published! Instagram Media ID: {media_id}")
    
    # Fetch permalink
    time.sleep(2)
    info_resp = requests.get(
        f"{BASE_GRAPH_URL}/{media_id}",
        params={"fields": "id,permalink,caption", "access_token": INSTAGRAM_CONFIG["access_token"]}
    ).json()
    
    return info_resp


# ==============================================================================
# Main Orchestration
# ==============================================================================
def main():
    parser = argparse.ArgumentParser(description="Upload and publish Instagram Reels automatically.")
    parser.add_argument(
        "--video", "-v",
        default=os.path.join(os.path.dirname(__file__), "saen_gameplay_reel.mp4"),
        help="Path to local video file (MP4, WebM, MOV, etc.)"
    )
    parser.add_argument(
        "--caption", "-c",
        default="GTA VI Hype! 🎮 #gaming #gtavi #saengameplay #gta6",
        help="Caption for the Instagram Reel"
    )
    parser.add_argument(
        "--no-feed",
        action="store_true",
        help="Don't share the reel to the main profile grid feed"
    )
    
    args = parser.parse_args()

    print("=" * 60)
    print("🎬 INSTAGRAM REEL AUTO-UPLOADER")
    print(f"Account: {INSTAGRAM_CONFIG['account_id']}")
    print(f"Video:   {args.video}")
    print(f"Caption: {args.caption}")
    print("=" * 60)

    try:
        # Step 0: Ensure compatible format
        final_video_path = ensure_instagram_compatible_video(args.video)

        # Step 1: Upload to Cloudinary
        public_url = upload_to_cloudinary(final_video_path)

        # Step 2: Create Container
        container_id = create_reel_container(
            video_url=public_url,
            caption=args.caption,
            share_to_feed=not args.no_feed
        )

        # Step 3: Wait for processing
        wait_for_processing(container_id)

        # Step 4: Publish
        media_info = publish_reel(container_id)

        print("\n" + "=" * 60)
        print("🎉 SUCCESS! Reel is live on Instagram!")
        print(f"🔗 Link: {media_info.get('permalink', 'https://www.instagram.com/')}")
        print("=" * 60)

    except Exception as e:
        print(f"\n❌ Error occurred: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
