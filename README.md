# Postzee — OpenClaw Plugin

Generate AI images/videos and post to 30+ social media platforms from your OpenClaw agent.

## Installation

```bash
openclaw plugins install @zeelabs/openclaw-postzee
openclaw gateway restart
```

The plugin is distributed through ClawHub.

## Configuration

After installing, add your API key to the plugin config:

```json
{
  "plugins": {
    "entries": {
      "postzee": {
        "enabled": true,
        "config": {
          "apiKey": "YOUR_POSTZEE_API_KEY"
        }
      }
    }
  }
}
```

Then restart: `openclaw gateway restart`

## Where to find your API Key

1. Go to [postzee.app/settings/account/api](https://postzee.app/settings/account/api)
2. Click **Reveal**
3. Copy the **API Key** (the first field)

> **Important:** Copy only the API Key, NOT the MCP URL below it.

## What You Can Do

- **"Generate an image of a cat surfing at sunset"** — creates an AI image
- **"Create a 9:16 video of coffee being poured for TikTok"** — generates an AI video
- **"Post this to my Instagram and LinkedIn now"** — publishes to connected channels
- **"Schedule this for Friday 9am"** — schedules a post for Friday 9am in your team's time zone and confirms the day and time
- **"Make a talking-head video of my avatar reading this script"** — talking avatar video
- **"Upload ~/Pictures/launch.jpg and post it to X"** — uses your own media
- **"How many credits do I have?"** — checks your balance

## Available Tools

| Tool | Description |
|------|-------------|
| `postzee_get_credits` | Check AI credit balance |
| `postzee_list_channels` | List connected social media channels |
| `postzee_list_image_models` | Image models available now |
| `postzee_list_video_models` | Video models available now |
| `postzee_enhance_prompt` | Optimize prompts for better results |
| `postzee_generate_image` | Generate an AI image (supports avatars and influencers) |
| `postzee_generate_video` | Generate an AI video (text or image to video) |
| `postzee_check_job` | Check generation status |
| `postzee_upload_media` | Upload a local file or link to your media library |
| `postzee_list_avatars`, `postzee_get_avatar` | Consistent AI characters |
| `postzee_estimate_avatar_cost`, `postzee_create_avatar` | Price and create a character |
| `postzee_rename_avatar`, `postzee_delete_avatar` | Manage characters |
| `postzee_list_heygen_avatars`, `postzee_list_heygen_voices`, `postzee_generate_heygen_video` | Talking-head videos (HeyGen connection) |
| `postzee_get_team_time` | Team time zone, current date and time, next 14 days |
| `postzee_create_post` | Publish now, schedule, or save a draft |
| `postzee_get_post` | Publishing status and live link |

## Requirements

- [Postzee](https://postzee.app) account with API key
- AI credits for generation
- Connected social media channels (for posting)

## Links

- [Postzee](https://postzee.app) — Platform
- [Channels](https://postzee.app/channels) — Connect your social accounts
- [Credits](https://postzee.app/credits) — Buy credits
- [API Key](https://postzee.app/settings/account/api) — Get your key
- [Support](mailto:support@postzee.app) — Help
