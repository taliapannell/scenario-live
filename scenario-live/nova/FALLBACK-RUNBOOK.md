# Nova fallback runbook

## Before each session

1. In Terminal, open `scenario-live/looking-glass` and run `npm run health-check`.
2. Read every result. Do not start a guest session if any check says **FAIL**:
   - **Wired network** must find an active Ethernet/LAN connection.
   - **AWS Bedrock** must confirm credentials and a valid model response. If it fails, run `aws login`, then `./aws-credentials.sh`, restart Vite, and run the check again.
   - **MadMapper / StreamDiffusion** must accept the Maker's Lab default scene. This briefly sends that scene to the room.
   - **Sonos** must list the configured room. This checks the API and room listing, not audible playback.
   - **Scent relay / Olorama** sends one default-scent test. The relay can confirm that it sent a UDP command, but Olorama does not acknowledge UDP; confirm the device physically.
3. Keep the Nova browser open. The health script cannot check browser speech or the Looking Glass display; confirm Nova speaks and the display renders before guests arrive.

## Force scripted replies

Use the controls in the Nova panel at the lower left of the browser:

- Select **Fallback ON** to use scripted replies immediately. The panel should show **FORCED FALLBACK**.
- Select **Fallback OFF** to remove the operator override and return to automatic/live mode. If an automatic Bedrock failure already latched fallback for this session, the panel will still show **FALLBACK UNTIL SESSION RESET**.

In automatic mode Nova gives a short spoken stall line after the first failed Bedrock attempt, retries once, then switches to scripted replies if that retry fails. Each Bedrock attempt is bounded at **60 seconds**. The second failure reason and each scripted response are logged with timestamps in the browser console.

## Return to live mode

Automatic fallback stays active for the rest of the session, even if Bedrock recovers. At the end of the session, press **Ctrl+Shift+R** in the Nova browser to reset the demo; this clears the fallback latch and operator override. Run the pre-session health check again before starting the next session. Do not switch an automatically-failed session back to live mid-conversation.

## What can fail in the live flow

| Stage | What can go wrong | What Nova does |
|---|---|---|
| Client speech | Mic permission, speech recognition, or an empty transcript | No Bedrock turn is sent; check browser mic permission and the transcript. |
| Pre-session context | The local brief service is unavailable | The brief is omitted; the conversation continues. |
| Bedrock/network | Expired credentials, denied access, throttling, network error, slow response, or malformed model payload | Retry once (60 seconds per attempt), then use scripted replies. |
| Response parsing | Missing or invalid `<reply>` is not usable | Retry, then use a scripted reply. Missing/unknown `<topic>` becomes `default`; missing/unmatched `<scent>` uses the default scent slot. An unusable scene prompt is skipped. |
| Voice | Browser speech synthesis or the selected output device fails | Scripted and live text use the same browser TTS; check browser audio/volume. No alternate voice is configured. |
| Scene / audio / scent | MadMapper, Sonos, or scent relay request fails | Each device request is independent and logs its own error; one failure does not stop the others. StreamDiffusion attempts its calm-scene fallback once. Olorama UDP has no acknowledgement. |

## If something is still wrong

- If health checks fail, keep guests out of the experience, fix the named service, and rerun the check. For expired AWS credentials, refresh them as above and restart Vite.
- If Nova is silent, check the browser's speech output/device volume and select **Fallback ON**. If the panel reports scripted replies but no voice, the issue is the browser TTS path.
- If a scene, sound, or scent does not change, check that service's address in `.env`, restart Vite after editing it, and verify the corresponding device manually. Do not keep retrying a failed device control during a guest session.
- If fallback itself fails, stop the demo and report the browser console error to the team. There is no prerecorded-session substitute.
