# Photo replies — design

> **STATUS: PLANNED, NOT IMPLEMENTED. Current behavior: photo/media rows are skipped with no reply; no image is ever sent.**

## Intent

The bot should understand one-to-one WhatsApp photos sent by the selected contact and generate a short TEXT reply that mentions what is in the photo, using the existing persona, availability note, memory, batching, and split-reply rules. The bot never sends an image back. A photo must never break detection or suppress the next text message.

## Evidence

- OpenAI SIWC preview limitations allow images as inputs when the selected model accepts them: https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
- Responses image part shape: `{"type":"input_image","image_url":"data:image/jpeg;base64,...","detail":"low"|"high"|"auto"|"original"}`; `image_url` is a URI with max length 20,971,520: https://developers.openai.com/api/reference/resources/responses/methods/create and https://platform.openai.com/docs/guides/images-vision
- Supported image types: PNG, JPEG, WEBP, non-animated GIF. Remote URLs are allowed by the API but a `127.0.0.1` URL is not reachable by OpenAI, so the companion must send bytes inline as a data URL. No ChatGPT cookies, login tokens, or API keys may accompany the image.
- SIWC requires `store:false`, `stream:true`, array `input`, and no Files API; use data URLs, not `file_id`.
- Vision capability can be derived from models.dev v2 `modalities.input` containing an image MIME type or generic `image`; SIWC `/v1/models` officially documents only `slug`, `display_name`, `visibility`, so capability must come from the public catalog with a conservative fallback.

## Decisions

- Opt-in setting `waar.imageReplies`, default **false**. When off, photos are skipped exactly as today. When on, eligible photos are downscaled locally and sent only to the local companion and then OpenAI.
- Downscale in the userscript to max 768 px on the long edge, JPEG quality 0.72, target data URL <= 1.5 MiB. Animated GIF is skipped. If the image cannot be read/downscaled same-origin, skip it safely.
- Companion `/reply` gains an optional `images` array aligned with `messages` (or one `image` with `message`) plus an `imageOnly` flag for captions absent; each item is a strict `data:image/(png|jpeg|webp|gif);base64,...` URL, decoded payload <= 1.5 MiB (about 2 MiB base64), max 2 images per request. Companion body cap raised to 6 MiB so two maximum images fit with JSON framing.
- Responses `input[].content` becomes an array of parts only for image requests: `input_text` wrapping the untrusted text plus `input_image` parts. Text-only requests keep the current string content shape so existing tests/contracts remain unchanged.
- Images are NOT persisted in local history; only a short textual marker such as `[photo]` is stored as the user turn to preserve context without unbounded image storage.
- Every existing safety gate remains: one-to-one identity, sender stamp, direction, freshness, batch, split, self-test exclusion, chat-switch/typing cancellation, loopback auth, opaque conversation ID, no recipient metadata.

## Non-goals

- No image generation, Files API, remote image URLs, video, stickers/GIF animation, or WhatsApp private-storage access.
- No automatic sending to groups.
- No provider other than ChatGPT OAuth in this plan.
