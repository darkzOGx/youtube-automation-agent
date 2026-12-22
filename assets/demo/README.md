# Dashboard assets

The [README](../../README.md) shows the fictional Engineering Lab channel from `npm run demo`. The screenshots use [four AI-generated illustrations](artwork/README.md). When an H.264 encoder is available, the demo builds temporary silent previews from these stills.

| [Overview](../screenshots/studio-overview.png) | [AI operator](../screenshots/studio-operator.png) | [Review studio](../screenshots/studio-review.png) |
| :---: | :---: | :---: |
| ![Engineering Lab review queue](../screenshots/studio-overview.png) | ![Channel strategy](../screenshots/studio-operator.png) | ![Concorde video preview](../screenshots/studio-review.png) |

## Local storyboard sample

[Download the silent MP4](https://github.com/darkzOGx/youtube-automation-agent/raw/refs/heads/master/assets/demo/storyboard.mp4) or [see the editor](../screenshots/studio-storyboard.png). Run `npm run sample` to recreate the 11-second landscape cut from [storyboard.txt](storyboard.txt) and [bridge.jpg](artwork/bridge.jpg). The example demonstrates local text layout, motion and crossfades. It uses one bundled illustration and no script or speech provider.

### Interface artwork

| Mark | Channel avatar | First video | Empty queue |
| :---: | :---: | :---: | :---: |
| <img src="../../dashboard/mark.svg" width="52" alt="Orange play mark"> | <img src="../../dashboard/channel.svg" width="74" alt="Sunset over a lake"> | <img src="../../dashboard/first-video.svg" width="166" alt="Video editor with an audio timeline"> | <img src="../../dashboard/queue.svg" width="110" alt="Stack of video previews"> |

The dashboard serves [Inter](../../dashboard/fonts/inter-latin-wght-normal.woff2) locally under the [SIL Open Font License](../../dashboard/fonts/LICENSE). See [screenshot instructions](../../CONTRIBUTING.md#readme-screenshots) to refresh these views.

## Recording a real production

Capture a real YouTube Automation Agent run in approximately 30–45 seconds:

1. Enter: `Create a channel about forgotten American engineering projects`.
2. Start generation and show strategy, script, narration, visuals, video, thumbnail, and SEO stages completing.
3. Open the generated real MP4 in Review Studio.
4. Show the factual-review and media-rights confirmations.
5. Approve the video and show its private YouTube schedule.

Use actual elapsed generation off camera and edit the recording for time. Do not imply that the full generation completed in 30–45 seconds. Blur credentials, OAuth data, channel IDs, and private upload details.

The final README asset should be optimized for GitHub rendering and accompanied by a linked full-resolution video.
