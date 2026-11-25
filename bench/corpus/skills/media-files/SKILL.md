---
name: media-files
description: Read images, audio and other binary files from disk as base64 content, check their size first, and package files as compressed resources. Use when the user asks to look at an image, attach a recording, or hand over a compressed file.
tools: [read_media_file, get_file_info, gzip-file-as-resource]
---

# Media and binary files

Binary content is expensive. One screenshot can cost more context than a whole source file.

## Steps

1. `get_file_info` first. Note size and type. Anything over a few megabytes deserves a question before reading.
2. `read_media_file` returns base64 with a MIME type. Images and audio come back as their own content types so a capable model can view or hear them; other files come back as a blob.
3. Describe what matters for the user's question. Do not echo base64 back into the conversation.

## Compressing for hand-off

`gzip-file-as-resource` takes a URL or data URI in `data`, a `name` for the output, and `outputType`:

- `resourceLink` (default): returns a link the client can read later. Use this for anything non-trivial.
- `resource`: returns the full compressed bytes inline. Only for small files.

## Pitfalls

- Do not use text readers on binary files; you will get mojibake.
- HEIC and RAW photos may not render in every client. Say what format it is if the image does not display.
- Media can contain personal data (faces, locations in EXIF). Do not extract or repeat that without a reason.
