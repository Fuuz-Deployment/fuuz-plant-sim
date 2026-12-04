# Bootcamp 301 slide deck

The trainer's walkthrough of the theory behind the twelve courses: why and how Fuuz connects to the plant, the gateway
and its drivers, flows, writing back safely, store and forward, data contextualization, the unified namespace and data
models, ERP and AI over MCP, then a slide per course that ties it to that theory. 79 slides.

It serves a live class and learners on their own from the same source:

| Output | For | Speaker notes |
|---|---|---|
| `dist/bootcamp-301-trainer.pptx` | The trainer, presenting live | Narration, then `TRAINER:` cues for the room |
| `dist/bootcamp-301-student.pptx` | Learners, in class or on their own | Narration only |
| `dist/bootcamp-301-study-guide.pdf` | Learners on their own, and the LMS | Each slide with its narration under it, one per page. The LMS turns a .pptx into a PDF and drops speaker notes, so this is the version to attach there |

Each slide's `notes` is the narration: written to the learner, enough to study the slide alone. Its `trainer` field
holds what only a live class needs (ask the room, coordinate the shared gateway). The tests keep the two apart.

The look matches the course covers on the LMS: midnight background, violet and amber cubes, the Fuuz logo, Inter for
the cover art, LMS violet `#4E25E2` as the accent on content slides.

## Build

```
npm install
npm run build        # writes the trainer and student .pptx
npm run study-guide  # renders the slides with PowerPoint, then writes the study guide PDF
npm run app-slides   # renders the slides, then writes ../slides/ for the app's Slides screen (WebP + slides.json)
npm test           # checks the source (see below)
```

The cover, divider and closing slides are rendered images: `lib/covers.mjs` draws them as HTML and screenshots them
with headless Microsoft Edge, so Inter is used even where it is not installed. Set `EDGE_PATH` if Edge is somewhere
else. Live text on content slides is Arial, so the deck edits cleanly in PowerPoint on any PC.

## Files

| Path | |
|---|---|
| `deck.yaml` | Title, footer and the order of the sections |
| `sections/<nn>-<name>.yaml` | One section: its divider (`artTitle`, `kicker`, `lead`) and its slides. Every slide has `notes` (narration); some have `trainer` (live-class cues) |
| `diagrams/*.svg` | The diagrams, about 100 units to the inch. `_style.svgfrag` holds the shared classes and is inserted at `<!--style-->` |
| `lib/deck.mjs` | Reads the YAML and joins each `kind: course` slide to its course's `paths/*/00-overview.md` (title, summary, simulators) |
| `lib/covers.mjs` | The LMS cover style, for the art slides |
| `build-deck.mjs` | Lays out each slide kind with pptxgenjs, once per edition |
| `scripts/app-slides.mjs` | The Slides screen's export: each slide as 1280x720 WebP plus `slides.json` (narration, trainer cues, and a `source` hash of what the slide shows) |
| `study-guide.mjs`, `scripts/render-slides.ps1` | The study guide: slide images from PowerPoint, narration from the YAML, PDF from headless Edge |
| `brand/` | Fuuz logos and Inter (OFL) for the cover art |
| `test/deck.test.mjs` | Narration never speaks to a trainer and the student edition carries no trainer cues; every slide has notes and a known kind, every diagram exists and is clean UTF-8, courses 1 to 12 each have a slide with valid tags, and every `code` name on a slide exists in the bootcamp source, so a renamed flow fails the test instead of the slide going stale, and `../slides/` still matches the deck (run `npm run app-slides` when it does not) |

Slide kinds: `cards`, `diagram` (with optional `points`), `table`, `statement`, `steps`, `course`, `matrix` (built
from each course slide's `tags`), `closing`. Course titles and summaries come from the courses, so they always match
the app.
