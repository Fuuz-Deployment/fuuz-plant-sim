// Creates (or completes) the Bootcamp 301 theory course on lms.fuuz.com from dist/lms/course.json, as a DRAFT.
// Run it with the Playwright MCP tool browser_run_code_unsafe (filename = dist/lms/upload-playwright.js, which
// course.mjs writes from this template with the dist path filled in), in a Playwright page already signed in to the LMS as
// an admin. It attaches the local files to a hidden file input, then calls the LMS's own admin API from the page with
// the signed-in session, so no credentials or tokens pass through this script.
// Safe to re-run: an existing course with the same title is completed, not duplicated (chapters and lessons are matched
// by title). It never publishes the course and never sets a price.
async (page) => {
  const DIST = '__DIST__';
  const files = ['lms/course.json', 'art/lms-cover.png', 'bootcamp-301-study-guide.pdf',
    ...'__PDFS__'.split(',').map((f) => `lms/${f}`)];
  await page.evaluate(() => {
    document.getElementById('__bc301')?.remove();
    const i = Object.assign(document.createElement('input'), { type: 'file', id: '__bc301', multiple: true });
    i.style.display = 'none'; document.body.appendChild(i);
  });
  await page.setInputFiles('#__bc301', files.map((f) => `${DIST}/${f}`));
  return await page.evaluate(async (paths) => {
    const byPath = {}; [...document.getElementById('__bc301').files].forEach((f, i) => { byPath[paths[i]] = f; });
    const log = [];
    const api = async (method, url, body) => {
      const isForm = body instanceof FormData;
      const r = await fetch(url, { method, credentials: 'include', headers: isForm || !body ? {} : { 'Content-Type': 'application/json' }, body: isForm ? body : body && JSON.stringify(body) });
      const text = await r.text(); let j; try { j = JSON.parse(text); } catch { j = text; }
      if (!r.ok) throw new Error(`${method} ${url} -> ${r.status} ${typeof j === 'string' ? j.slice(0, 300) : JSON.stringify(j).slice(0, 300)}`);
      return j;
    };
    const { course, chapters } = JSON.parse(await byPath['lms/course.json'].text());
    const lang = course.language;

    const cats = await api('GET', '/api/category?perPage=100');
    const category = (cats.data || []).find((c) => c.title === course.category);
    if (!category) throw new Error(`no category ${course.category}`);

    const all = await api('GET', `/api/course/all?perPage=200&language=${lang}`);
    let courseId = (all.data || []).find((c) => c.title === course.title)?.id;
    if (courseId) log.push(`course exists: ${courseId}`);
    else {
      const fd = new FormData(); fd.append('file', byPath[course.cover] || byPath['art/lms-cover.png']); fd.append('resource', 'course');
      const up = await api('POST', '/api/file', fd);
      const created = await api('POST', '/api/course', {
        title: course.title, description: course.description, language: lang, categoryId: category.id, status: 'draft',
        thumbnailS3Key: up.fileKey ?? up.data?.fileKey, thumbnailPositionY: 50, learningOutcomes: course.learningOutcomes,
      });
      courseId = created.data.id; log.push(`course created: ${courseId}`);
    }
    if (course.hasCertificate) await api('PATCH', `/api/course/update-has-certificate/${courseId}`, { hasCertificate: true });

    const current = async () => (await api('GET', `/api/course/beta-course-by-id?id=${courseId}&language=${lang}`)).data;
    let state = await current();
    if (state.status !== 'draft') log.push(`WARNING: course status is ${state.status}; left as is`);
    for (const ch of chapters) {
      let chapter = (state.chapters || []).find((c) => c.title === ch.title);
      if (!chapter) {
        const r = await api('POST', '/api/chapter/beta-create-chapter', { courseId, title: ch.title });
        log.push(`chapter: ${ch.title}`); state = await current();
        chapter = state.chapters.find((c) => c.id === r.data.id);
      }
      for (const l of ch.lessons) {
        if ((chapter.lessons || []).some((x) => x.title === l.title)) continue;
        if (l.type === 'quiz') {
          await api('POST', '/api/lesson/beta-create-lesson/quiz', {
            chapterId: chapter.id, title: l.title, type: 'quiz', thresholdScore: l.thresholdScore,
            attemptsLimit: l.attemptsLimit, quizCooldownInHours: l.quizCooldownInHours, questions: l.questions,
          });
          log.push(`  quiz: ${l.title} (${l.questions.length})`);
          continue;
        }
        const made = await api('POST', '/api/lesson/beta-create-lesson', { chapterId: chapter.id, type: 'content', title: l.title, description: l.intro });
        const lessonId = made.data.id;
        let html = l.intro;
        for (const f of l.files) {
          const fd = new FormData();
          fd.append('file', new File([byPath[f.path]], f.name, { type: 'application/pdf' }));
          fd.append('language', lang); fd.append('title', f.name); fd.append('description', f.name); fd.append('lessonId', lessonId);
          const up = await api('POST', '/api/lesson/upload-files-to-lesson', fd);
          const url = `/api/lesson/lesson-resource/${up.data.resourceId}`;
          const name = f.name.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
          html += f.mode === 'preview'
            ? `<div data-node-type="pdf-preview" data-src="${url}" data-name="${name}"></div>`
            : `<div data-node-type="downloadable-file" data-src="${url}" data-name="${name}"></div>`;
        }
        if (l.files.length) await api('PATCH', `/api/lesson/beta-update-lesson?id=${lessonId}`, { language: lang, description: html });
        log.push(`  content: ${l.title} (${l.files.length} file${l.files.length === 1 ? '' : 's'})`);
      }
      state = await current();
    }
    const final = await current();
    return {
      courseId, url: `${location.origin}/admin/beta-courses/${courseId}/authoring`, status: final.status, hasCertificate: final.hasCertificate,
      chapters: final.chapters.map((c) => `${c.title}: ${c.lessons.map((x) => x.type).join(', ')}`), log,
    };
  }, files);
}
