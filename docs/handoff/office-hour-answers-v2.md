# Office hour answers, Thu 17 Dec 2026 (9:00 AM PT)

Sources: Chris's transcript and AI notes (no recording was made), chat screenshots Q1 to Q17, the Slack channel screenshot, and GitHub Discussion #258. The transcript is machine-made and parts of the first 15 minutes are garbled; answers drawn from those parts are marked **(garbled, gist only)**. Speakers: Olivier Francon (organiser), Noravee Kanchanavatee and Deepak Singh (Cognizant).

For the repo: upload this file as `docs/handoff/office-hour-answers-v2.md`. **Version 2, 18 Dec:** adds the organisers' FAQ, Chris's cleaner transcript and the #258 answer (§4); Q2 and Q3 now answered.

## 1. Our nine questions

| # | Question | Answer | Status | Source |
|---|---|---|---|---|
| 1 | Which provider keys will the judging batch set? | Judges bring their own router or key: any OpenAI-compatible endpoint; some will use Otari, some an OpenAI or Anthropic key. "Leave it as open as possible." #258 (another entrant, JayDev-27, not official) says the checker tries `CONFORMANCE_*_API_KEY` for Otari, OpenAI, OpenRouter, Gemini, Anthropic, Hugging Face and Groq in a set order. | Answered in practice | 31:58 to 32:27; #258 |
| 2 | At the free-allowance limit, is a 200 with an in-chat "add your key" message fine? | Yes: "the 200 status should be fine... it will not block the Stage One check" (Noravee, Olivier); the FAQ repeats it. #258 code trace (unofficial): send it as an ordinary assistant message, no error object. | Answered | 12:22; FAQ 18 Dec; #258 |
| 3 | Do judges mark down overlap with similar entries? | Not directly. Deepak and Olivier: they want unique, useful cases and will filter out vibe-coded entries that copy basic examples (a coffee shop was the example). A real business that people actually use counts for more. | Answered (FAQ: entries grouped by use case; generic copies stand out less) | 08:27; FAQ 18 Dec |
| 4 | Server-side check model, disclosed and capped: OK? | Fine. If it ever uses the visitor's or judge's own key, ask for their consent first; their key may only go to the provider or router. The site may also answer some requests without an LLM at all. | Answered | 09:58 to 11:19 (garbled, gist only); 33:08 |
| 5 | Labelled persona switch so one judge can test requester and approver? | "Yes, definitely." A way to switch between the two people so judges see both sides is "really nice". | Answered | 11:22 to 12:09 |
| 6 | One submitted URL, five sites: what does Stage 1 check? | Stage 1 checks only the submitted URL, which must hold the agent manifest. Partner sites are listed in the manifest and described in the submission text (what each does and what it connects to). Separate origins and separate base paths with separate manifests are both acceptable; cross-origin is optional. | Answered | 19:37 to 20:24; 33:34 to 34:23; 02:07 to 04:38 |
| 7 | Stage 1 outage outside our control: recheck? | The script retries. A short outage is fine; only a site down for days is a problem. Retries happen before the list goes to judges. | Answered | 20:28 to 21:29 (garbled, gist only) |
| 8 | Sandbox screens of Slack, Stripe or QuickBooks in the video? | Yes, show them, especially when the agent really sends a Slack message; judges value seeing the result in the third-party app. | Answered, reverses our M8 | 21:29 to 22:25 |
| 9 | Is community contribution judged only under Potential Impact? | Yes (Deepak). Stick to the four Devpost criteria. State any community contribution clearly in the submission, since judges weigh criteria differently. | Answered | 22:25 to 23:47 |

## 2. Other answers that affect SpendWrit

- **Top disqualifier:** the submitted URL must serve the agent manifest (`agent-manifest.json`). Run the official test script before submitting. Organisers may run it on early submissions and warn, but don't count on it. (02:07 to 04:38; 46:02 to 47:17)
- **No-key or script fallback:** allowed, but it must sit behind the base URL named in the manifest, and the agent part must still exist so a model can run the network's instructions. A script can count as the "model". (36:00 to 37:35; 43:06 to 43:45)
- **Judges' path:** submission form first (they can search its fields and the video transcript, so use clear keywords), then the video, then the live site if interested. They may go straight to the site. (29:46 to 31:17; 38:14)
- **What judges look for first:** what the site does, why it's useful, and why people would use it. Proof of agentic flow is mainly the trace in their own router (e.g. Otari). (31:17 to 33:08)
- **Security:** not in the spec, but judges will find injection resistance and safe actions interesting; highlight it in the submission. Safe and useful beats risky and complete. (27:12 to 29:13)
- **Demo mode:** a guided scenario mode for judges is welcome; no real-world side effect needed (asked about relief coordination). (51:38 to 52:27)
- **Self-built partner sites with sample data:** judges won't rank them lower; mimicking how the businesses would behave if agentic is appreciated. Good for our five sites. (48:09 to 49:03)
- **Video:** under 2 minutes; slides, zoom-ins, screenshots and sped-up waits are fine if it's clear they're sped up; it must show the real, working site; synthetic data is fine; voice-over tools and AI dubbing are fine; English subtitles work. (39:38 to 41:24; 52:51; 26:12 to 27:12)
- **After submission:** no repo or code submission required; fixes after the deadline are fine and security fixes are encouraged. (41:24 to 42:30)
- **Uptime:** up from submission (11 Jan) through 18 Jan at least; longer if you win or want to be featured. (18:06 to 19:03; 38:14 to 39:38)
- **Timeline:** judging starts 11 Jan for about a week; winners contacted privately around 18 or 19 Jan, public announcement around 20 Jan during Davos week. (34:50 to 35:22)
- **Prizes:** $13,000 total, unchanged: 1st $5,000 + $1,500 Otari credit + swag, 2nd $3,000, 3rd $2,000, plus credits and swag. No full leaderboard; Devpost gallery opt-in. No Otari credits left now. (24:13 to 25:36; 58:52 to 01:00:58)
- **Ownership:** entrants keep all rights. Eligibility: age of majority; prizes may be taxable. (45:10; 54:59 to 56:04)
- **Runtime:** copying the repo runtime is fine; organisers plan importable libraries after the challenge. (57:43 to 58:52)
- **Where to ask:** GitHub Discussions (Q&A, Show and tell) and the Slack channel; no Discord. Maybe one more office hour in early January. (49:30 to 50:32; 01:01:39)

## 3. Proposed design changes (Chris decides)

1. **M8 reversed:** the video may show the Slack approval, Stripe sandbox and QuickBooks results. Update build plan day 19 and the video script; drop office-hour question 6 from the build plan.
2. **Persona switch confirmed:** keep the labelled requester/approver switch; add a short guided "judge demo" scenario.
3. **Submission text:** add plain keywords (procurement, spending authority, UCP checkout, mandates, prompt-injection defence), a security section, the five sites and what each connects to, and the community items under Potential Impact.
4. **Provider coverage:** BYOK accepts any OpenAI-compatible endpoint plus Anthropic, with Otari and OpenRouter as easy picks; test the real request with at least two providers.
5. **Settled 18 Dec:** the quota-out reply is an ordinary 200 assistant message; keep the judging-week reserve for the judges' experience.

## 4. Updates, 18 Dec

Sources: the Devpost update "Office hour Dec 17 summary & FAQ", Chris's AI summary and cleaner partial transcript (Q1 to 9), and the 18 Dec answer on Discussion #258 by vishalhabib99 (another entrant who read the checker code at `0cd82ff`; not an organiser). The Fireflies page shows nothing without signing in, so it was not read.

- **Visitor keys must go straight to the provider or router, never to the entrant's server; breaking this disqualifies** (Noravee, 11:02; FAQ). Our v2 `/llm/byok` same-origin proxy broke this rule; v3 removes it.
- **Our own keys stay server-side with usage limits** ("treat LLM keys like credit cards", 06:55). The `/llm/default` proxy already does this.
- **No-key mode:** a fallback script behind the manifest's base URL is fine, but the agent must still run the network's instructions and visitors must be able to enter a key. A script can count as the model if the interface is chat in, answer out.
- **Out-of-allowance:** 200 with an in-chat request for the visitor's key won't fail Stage One (FAQ; 12:22).
- **#258 code trace (unofficial):** in scripted visits the checker's request-gate script answers `page.runs` and supplies the completion marker, so the page must send the request, show the script's text or run its tool call; only `page.model` reaches our router; a 200 with a normal reply is router-pass with no `byok_router` fallback; a 200 carrying an `error` object is judged by its `errorStatus` (402, 429 or 5xx = router-down, else router-refused).
- **Accept any OpenAI-compatible endpoint** for BYOK (FAQ).
- **Mobile:** mobile-only builds are fine; say in the submission which devices the site works best on.
- **Video:** English subtitles (action item); real site behaviour, not concept footage.
- **Synthetic data:** label it clearly.
- **After submission:** fixes are fine; keep judges able to follow changes from what the video shows.
- **MCP:** an external MCP service is not required (ours stays).
- **Timeline:** 11 Jan deadline, Stage One runs and judging starts; 18 Jan earliest takedown if not winning; winners contacted 18 to 19 Jan; announcement around 20 Jan.
- **Community:** the repo has a page where entrants list their sites.
