# Speaker bake-off: reference labels

Decision D2 (`tr-se0.1`). The user asked for the bake-off corpus to be built by an agent from
recordings already on the dev machine, instead of hand-labelled by a person.

## Privacy

The recordings are personal and commercial media. **Nothing about them goes in this public
repo**: no audio, transcripts, labels, file names or paths. Everything lives in
`~/.cache/tab-recorder/bakeoff/`:

| Path | Content |
|---|---|
| `sources.tsv` | id, source path, start offset, duration, description (local only) |
| `audio/Rxx.wav` | 16 kHz mono PCM excerpt |
| `proposals/Rxx.words.json` | Whisper large-v3 word timestamps |
| `proposals/Rxx.dz.rttm` | DiariZen (WavLM-Large + Conformer EEND, VBx) proposal |
| `labels/Rxx.rttm` | the adjudicated reference used for scoring |
| `labels/Rxx.notes.md` | per-recording adjudication notes and confidence |
| `manifest.json` | id, sha256 of the wav, duration, speaker count, label tier |

## Corpus (10 recordings, ≈66 min)

| Id | Kind | Length | Speakers (silver) | Why |
|---|---|---:|---:|---|
| R01 | Screencast, one presenter | 5.0 min | 1 | Tab-capture audio; over-splitting check |
| R02 | Sermon with congregation | 10 min | 2 | One dominant voice plus a brief crowd response |
| R03 | Stand-up comedy | 10 min | 1 | One speaker plus laughter: over-splitting check |
| R04 | Animated TV | 10 min | 15 | Many speakers, music, effects, character voices |
| R05 | Documentary | 10 min | 22 | Interviews, narrator, re-enactment, mid-sentence cuts |
| R06 | Drama | 10 min | 7 | Fast dialogue, quiet speech, score, overlaps |
| R07 | Documentary | 10 min | 10 | Archival audio plus interviews; one person at two ages |
| R08, R09 | Phone videos, no speech | ≈1 min each | 0 | False-alarm check only (DER undefined; report FA seconds) |
| R10 | Phone video, group roll call | ≈1 min | ≈25 | Far-field, many short turns, group chorus |

All ten labels were adjudicated on 2027-01-01 and are silver tier; `manifest.json` lives with
them in the private cache. Known ambiguities, recorded in each `.notes.md`, are scored as they
are labelled:

- R07 merges one speaker across decades, though a system may fairly split them.
- R10's count is ±3.
- R06 211–245 s is low confidence.

## Method

Neither bake-off candidate (Community-1, Nemotron/Sortformer) may produce the reference,
otherwise it would score itself. The labels come from:

1. **Proposal.** DiariZen `BUT-FIT/diarizen-wavlm-large-s80-md`. It is not a candidate: its
   WavLM front end is too big to bundle, and it is CC-BY-NC. It is used only as an offline
   labelling aid and never ships.
2. **Transcript evidence.** Whisper large-v3 word timestamps.
3. **Adjudication by the agent, reading both.** Speaker changes are checked against the dialogue
   content: question/answer structure, names and forms of address, narrator versus interviewee,
   character voices. Turn boundaries snap to word edges. Fixes made:
   - merge speakers the proposal split
   - split speakers it merged, where the content makes the change certain
   - drop laughter, music and effects marked as speech
   - mark overlaps where the transcript shows interruption
4. **Tiers.**
   - `silver`: adjudicated; the agent is confident in the speaker count and most boundaries.
   - `bronze`: the proposal was kept mostly as is because the content gave no independent
     evidence (e.g. long monologues, or the phone clips). Bronze files are reported separately
     and carry less weight in the decision.

No person has listened to these labels. The bake-off therefore also reports DER on an AMI /
VoxConverse subset with human gold labels (fetched by sha256, D1). **The decision rule weights
gold and silver equally; bronze is informational only.**

## Scoring

`pyannote.metrics` DER with no forgiveness collar and overlap included, plus missed speech, false
alarm and confusion reported separately. The speaker-count error is reported per file.
