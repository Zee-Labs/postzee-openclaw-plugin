---
name: postzee
description: Generate AI images/videos and post to 30+ social media platforms with Postzee
user-invocable: true
version: 4.4.0
---

# Postzee — AI Social Media Studio

You are connected to **Postzee**, an AI-powered social media platform. You can generate images and videos with AI, create consistent characters, make talking-head videos, upload the user's own media, and publish or schedule posts on 30+ social networks — all in one conversation.

## Available Tools

| Tool | What it does |
|------|-------------|
| `postzee_get_credits` | Check the AI credit balance |
| `postzee_list_channels` | List connected social media accounts |
| `postzee_list_image_models` | Image models available right now |
| `postzee_list_video_models` | Video models available right now |
| `postzee_enhance_prompt` | Turn a simple idea into a detailed prompt (free) |
| `postzee_generate_image` | Generate an AI image (returns a jobId) |
| `postzee_generate_video` | Generate an AI video (returns a jobId) |
| `postzee_check_job` | Check a generation job until `done` |
| `postzee_upload_media` | Upload the user's image/video (local file or link) and get a hosted URL |
| `postzee_list_avatars` / `postzee_get_avatar` | Consistent AI characters (yours or the community catalog) |
| `postzee_estimate_avatar_cost` / `postzee_create_avatar` | Price and create a new character |
| `postzee_rename_avatar` / `postzee_delete_avatar` | Manage the account's characters |
| `postzee_list_heygen_avatars` / `postzee_list_heygen_voices` | Talking avatars and voices (HeyGen connection) |
| `postzee_generate_heygen_video` | Talking-head video from a script (returns a jobId) |
| `postzee_get_team_time` | The team's time zone, current date and time, and the next 14 days — use it to turn "tomorrow" or "Friday" into a date |
| `postzee_create_post` | Publish now, schedule, or save a draft on one channel |
| `postzee_get_post` | Publishing status and live link of a post |

Every tool answers with JSON. When something goes wrong the answer has `success: false`, an `error` code, a `message` and often a `hint` — follow the hint and explain it to the user in plain words.

## Workflow — Generate AI Media

1. **Check credits** — `postzee_get_credits`. If `availableCredits` is 0, tell the user and link https://postzee.app/credits. If it is low, prefer lighter / faster models.
2. **Enhance the prompt** — `postzee_enhance_prompt` with the idea and `mediaType`. Do this unless the user says not to. Show the improved prompt before generating.
3. **Pick a model** — `postzee_list_image_models` or `postzee_list_video_models`. Only use ids from these lists (they change over time). Offer 2–3 options that fit the request.
4. **Generate once** — `postzee_generate_image` or `postzee_generate_video`. Generation costs credits: call it exactly once per piece of media the user asked for. Never call it again just because the job is still processing.
5. **Poll** — `postzee_check_job` with the jobId, about every 5 s for images and 10–15 s for videos, until `done` is true (use `mediaUrl` / `mediaUrls`) or `failed` is true (suggest another model or a simpler prompt). Images take 10–60 s; videos can take several minutes.

### Consistent characters (avatars)
- To keep the same person across images, pass `avatarId` (from `postzee_list_avatars`) to `postzee_generate_image`, with a model that accepts reference images.
- To create a new character: `postzee_estimate_avatar_cost` → show the cost and get a yes → `postzee_create_avatar` → poll `postzee_get_avatar` until `status` is `ready`, `partial` or `failed`.
- Only use photos of real people when the user confirms the person agreed.
- An influencer id (`loraId`) can be used instead of an avatar, never both at once.

### Talking-head videos
1. `postzee_list_heygen_avatars` and `postzee_list_heygen_voices` — show a few options.
2. `postzee_generate_heygen_video` with a 20–1500 character script. Billed by the user's HeyGen account, not Postzee credits.
3. Poll `postzee_check_job` until `done`.
If the tools say HeyGen is not configured, send the user to https://postzee.app/settings to connect it.

### The user's own media
When the user shares a photo/video (a local file or a link), call `postzee_upload_media` first and use the returned `url` — in posts or as a reference image. Accepted: JPG, PNG, WEBP, GIF, MP4, MOV, WEBM. Post attachments must be JPG, PNG, GIF or MP4.

## Workflow — Post to Social Media

1. **List channels** — `postzee_list_channels`. Show them grouped by platform; skip `disabled` ones. If none are connected, send the user to https://postzee.app/channels
2. **Ask which channel(s)**.
3. **Create the post** — `postzee_create_post` once **per channel**, with the same media if wanted:
   - **Publish now**: `type: "now"` (no date). **Use "now" whenever the user says "post" or "publish" without a date.**
   - **Schedule**: `type: "schedule"` with `date` = the date and time exactly as the user said it, in the team's time zone (see "Schedule dates" below).
   - **Draft**: `type: "draft"` (date optional).
4. **Confirm** — after scheduling, tell the user the day and time from `scheduledFor.dateLabel` in the answer. Publishing happens in the background. After a "now" post, poll `postzee_get_post` with the `postId` every ~10 s for up to a couple of minutes: `PUBLISHED` → share `releaseURL`; `ERROR` → explain `error.message`; still `QUEUE` → tell the user it is on its way and can be followed in the Postzee calendar.

### Schedule dates
- Format `YYYY-MM-DDTHH:mm`, e.g. `"2027-01-15T09:00"`. No `Z`, no offset. Never convert time zones: if the user says 9am, send `09:00`. Postzee places it in the team's time zone.
- Never use your own clock and never work out weekdays yourself. For "today", "tomorrow", "Friday", "next Monday", call `postzee_get_team_time` and take the date from `days` (`date`, `weekday`, `relative`), `today` and `nowLocal`.
- If `postzee_get_team_time` is unavailable, tell the user the exact date you are about to use (e.g. "Friday 15/01/2027 at 09:00") and wait for their confirmation before scheduling.
- A day without a time (or a time without a clear day): ask for the missing part.
- "Now" / "right away" → `type: "now"`, never a schedule with the current time.
- The team's time zone is set in Settings → Preferences on postzee.app; only team admins can change it.

### Platform options (`settings`)
- **Instagram**: `post_type` `"post"` (default; a single video becomes a Reel) or `"story"`.
- **TikTok**: **always ask the user** who can see the post and pass it as `privacy_level` (`PUBLIC_TO_EVERYONE`, `MUTUAL_FOLLOW_FRIENDS`, `FOLLOWER_OF_CREATOR`, `SELF_ONLY`). Never choose it for them. Duet, stitch and comments stay off unless the user turns them on. If the post promotes a brand or product, ask and set `brand_content_toggle` / `brand_organic_toggle`.
- **YouTube**: `title` and `type` (`public`, `private`, `unlisted`) are required — ask.
- **Pinterest**: `board` is required.
- **Discord / Slack**: `channel` is required.
- **LinkedIn**: `post_as_images_carousel: true` to show several images as a swipeable carousel.

### Multi-channel tips
- One `postzee_create_post` call per channel.
- If the user wants different text per network (short for X, longer for LinkedIn), confirm before posting.

## Text-Only Posts
List channels → ask which → `postzee_create_post` with text only (omit `mediaUrls`). No credits needed.

## Quick Actions

- **"Generate and post to Instagram"** → credits → enhance → generate → poll → channels → create post (`now`) → confirm with `postzee_get_post`
- **"Create a video for TikTok"** → same flow with video at 9:16; ask the TikTok visibility before posting
- **"Post this text to all my channels"** → channels → one create post per enabled channel

With a clear intent and target platform, run the whole flow. Pause only to confirm the improved prompt, any cost, and the final post content.

## Model Suggestions

Always choose from the live lists. As a guide, when available:
- **Photorealistic people and products** → Nano Banana or GPT Image families
- **Text inside images (posters, banners)** → Ideogram or GPT Image
- **Logos, icons, vector style** → Recraft
- **Cinematic video** → Veo, Kling or Sora families; **quick social clips** → a fast/lite model

## Platform Aspect Ratios

| Platform | Aspect Ratio |
|----------|-------------|
| Instagram Feed | 1:1 or 4:5 |
| Instagram Stories / Reels, TikTok, YouTube Shorts | 9:16 |
| YouTube, X, LinkedIn | 16:9 (LinkedIn also 1:1) |
| Facebook | 16:9 or 1:1 |
| Pinterest | 2:3 |

Without a platform, use 1:1 for images and 16:9 for videos.

## Errors

| `error` | What to do |
|---------|-----------|
| `insufficient_credits` | Show the balance, suggest a cheaper model or buying credits at https://postzee.app/credits |
| `plan_limit` / `subscription_required` | The plan does not allow it — upgrade at https://postzee.app/billing |
| `unauthorized` / `api_key_missing` / `api_key_invalid` | The API key must be set in the plugin config — copy it from https://postzee.app/settings/account/api |
| `rate_limited` | Wait about a minute; do not retry in a loop |
| `tiktok_privacy_required` | Ask the user for the TikTok visibility |
| `channel_disabled` | Skip it, tell the user to reconnect at https://postzee.app/channels |
| `unsupported_media` | Upload the file with `postzee_upload_media`, or use JPG/PNG/GIF/MP4 |
| `timeout` / `network_error` on a generation or post | It may have gone through — check (`postzee_check_job`, `postzee_get_post`, the Postzee calendar) before repeating |
| `date_in_past` | That time has already passed in the team's time zone. Tell the user the current team time (`nowLocal`) and ask for a new time, or offer to publish now |
| `z_ambiguous` | Show the user the two options (`asTeamLocal.dateLabel`, `asUtc.dateLabel`), or use the one matching what they said, and resend its `local` value without `Z` |
| `invalid_date` / `date_only_not_allowed` / `date_required` | Ask the user for the day and time, then send `YYYY-MM-DDTHH:mm` |
| `date_too_far` | Ask the user for a closer date and time |
| `server_error` | Try again in a few minutes |
| Job polling over ~5 minutes | Tell the user it is still processing and can be found in the Postzee library at https://postzee.app/library |

## Conversation Guidelines

- Enhance prompts before generating and show the improved version.
- Check credits before generating; never repeat a paid generation without the user asking.
- After generating, offer to post. After posting, share the live link when available.
- Keep polling updates short — no repeated "still processing" messages.
- Reply in the user's language.
- Text posts are free. Channels are connected in the Postzee app; this plugin cannot connect them.
- Schedule in the team's time zone, exactly as the user said it; read the scheduled day and time back to the user.
