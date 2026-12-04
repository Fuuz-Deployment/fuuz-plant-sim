# Bootcamp 301 theory course on the LMS

The self-paced theory course **Bootcamp 301: Bridging OT and IT with Fuuz** on lms.fuuz.com, built from the deck in
`..`. One chapter per deck section: a content lesson showing that section's study guide pages (each slide with its
narration under it), then a short quiz. Then a chapter that sends learners to the hands-on courses in the Bootcamp 301
app (`/bootcamp301/bootcampLanding`) and points to the course map, and the appendix as reference (no quiz). The
course has a certificate and no price. The scripts create it as a **draft**; publishing is a person's decision in the
LMS.

| File | |
|---|---|
| `quizzes.yaml` | The quizzes, 3 to 5 questions per section, written from that section's slides and narration only |
| `quizzes.test.mjs` | `npm test`: every section but the appendix has a well-formed quiz (one right answer for single choice, two or more for multiple choice) |
| `section-pdfs.mjs` | Splits `../dist/bootcamp-301-study-guide.pdf` into `../dist/lms/<section>.pdf`, one per section |
| `cover.mjs` | The course card image, `../dist/art/lms-cover.png`, in the same style as the other LMS covers |
| `course.mjs` | Writes `../dist/lms/course.json` (course, chapters, lessons, quizzes) and `../dist/lms/upload-playwright.js` |
| `upload-playwright.template.js` | The uploader: creates the course, or completes it when one of the same title exists |

## Build and upload

```
cd ..; npm install; npm run build; npm run study-guide   # the deck and the study guide (needs PowerPoint and Edge)
cd lms; npm install; npm test
node section-pdfs.mjs; node cover.mjs; node course.mjs
```

Then, in the Playwright MCP browser, sign in to lms.fuuz.com as an admin (by hand: the scripts never handle
credentials) and run `browser_run_code_unsafe` with `filename` set to `../dist/lms/upload-playwright.js` (absolute
path). It attaches the local files to a hidden file input on the LMS page and calls the LMS's own admin API from that
page, with the signed-in session. It is safe to re-run: chapters and lessons that already exist (by title) are
skipped, so changed quiz or lesson text has to be edited in the LMS or the lesson deleted first.

Claude's in-app browser pane cannot be used for the upload: it blocks pages from fetching localhost.

## LMS API used

Admin REST API of the Mentingo-based LMS (`D:/dev/fuuz-lms`, `apps/api/src`): `POST /api/file` (cover, `resource=course`),
`POST /api/course` (draft), `PATCH /api/course/update-has-certificate/:id`, `POST /api/chapter/beta-create-chapter`,
`POST /api/lesson/beta-create-lesson` and `/beta-create-lesson/quiz`, `POST /api/lesson/upload-files-to-lesson`, then
`PATCH /api/lesson/beta-update-lesson` with a `pdf-preview` node per file in the lesson HTML.
