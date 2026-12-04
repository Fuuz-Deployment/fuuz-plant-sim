# Bootcamp 301 theory courses on the LMS

The Bootcamp 301 theory on lms.fuuz.com, built from the deck in `..`. It is published as five short courses, run in
order by the **Bootcamp 301 Developer Path**, a native LMS learning path ("development path" in the LMS menu). The
original single course with every section is still defined here, so it can be rebuilt, but it is not in the path.

| Course | Deck sections |
|---|---|
| Part 1: Why Bridge OT and IT, and the Fuuz Architecture | Welcome, 1, 2 |
| Part 2: Flows and Writing Back Safely | 3, 4 |
| Part 3: Resilience and Data Contextualization | 5, 6 |
| Part 4: The Unified Namespace and Data Models | 7 |
| Part 5: Enterprise Meets Floor, and AI over MCP | 8, 9 (course map), 10 (wrap-up), the hands-on handoff, appendix |

Each deck section is a chapter: a content lesson showing that section's study guide pages inline (each slide with its
narration under it), then a short quiz. The appendix is reference only, with no quiz. The handoff chapter sends learners
to the Bootcamp 301 app (`/bootcamp301/bootcampLanding`). Every course is free, has a certificate and sits in the Fuuz Bootcamp 301 category (one category per bootcamp: 101, 201, 301; create it in the LMS first on a new tenant; categories have no visibility setting, and paths take no category). The path runs the
courses in sequence (each unlocks the next) and has its own certificate. The scripts only ever create **drafts**:
publishing is a person's decision in the LMS.

| File | |
|---|---|
| `courses.yaml` | The courses (title, cover text, summary, learning outcomes, sections) and the path. Change the split here |
| `quizzes.yaml` | The quizzes, 3 to 5 questions per section, written from that section's slides and narration only |
| `quizzes.test.mjs` | `npm test`: every section but the appendix has a well-formed quiz (one right answer for single choice, two or more for multiple choice) |
| `section-pdfs.mjs` | Splits `../dist/bootcamp-301-study-guide.pdf` into `../dist/lms/<section>.pdf`, one per section |
| `cover.mjs` | One card image per course and for the path, `../dist/art/lms-<key>.png`, in the style of the other LMS covers |
| `course.mjs` | Writes `../dist/lms/courses.json` (courses, chapters, lessons, quizzes, path) and `../dist/lms/upload-playwright.js` |
| `upload-playwright.template.js` | The uploader: creates whatever courses, chapters, lessons and path are missing |

## Build and upload

```
cd ..; npm install; npm run build; npm run study-guide   # the deck and the study guide (needs PowerPoint and Edge)
cd lms; npm install; npm test
node section-pdfs.mjs; node cover.mjs; node course.mjs
```

Then, in the Playwright MCP browser, sign in to lms.fuuz.com as an admin (by hand: the scripts never handle
credentials) and run `browser_run_code_unsafe` with `filename` set to `../dist/lms/upload-playwright.js` (absolute
path). It attaches the local files to a hidden file input on the LMS page and calls the LMS's own admin API from that
page, with the signed-in session.

It is safe to re-run. Courses and the path are matched by title, and chapters and lessons by title within their
course; only what is missing is created. The path's description, certificate and sequence settings, and its course
order, are kept in step with `courses.yaml`. It never changes the status or price of anything. Changed quiz or lesson
text has to be edited in the LMS, or the lesson deleted first so it is created again.

Claude's in-app browser pane cannot be used for the upload, because it blocks pages from fetching localhost.

## LMS API used

This is the admin REST API of the Mentingo-based LMS (`D:/dev/fuuz-lms`, `apps/api/src`).

- **Courses:** `POST /api/file` (cover, `resource=course`), `POST /api/course` (draft),
  `PATCH /api/course/update-has-certificate/:id`, `POST /api/chapter/beta-create-chapter`.
- **Lessons:** `POST /api/lesson/beta-create-lesson` and `/beta-create-lesson/quiz`,
  `POST /api/lesson/upload-files-to-lesson`, then `PATCH /api/lesson/beta-update-lesson` with a `pdf-preview` node
  per file in the lesson HTML.
- **Path:** `POST /api/learning-path` (multipart, draft, with `thumbnail`), `POST /api/learning-path/:id/courses`,
  `PATCH /api/learning-path/:id/courses/reorder`. The path description is shown as plain text, so it is not HTML.
