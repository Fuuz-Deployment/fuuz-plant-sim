// Creates, or completes, the Bootcamp 301 courses and learning path on lms.fuuz.com from dist/lms/courses.json.
// New courses and the path are created as DRAFTS; the status of anything that already exists is never changed.
// Run it with the Playwright MCP tool browser_run_code_unsafe (filename = dist/lms/upload-playwright.js, which
// course.mjs writes from this template with the dist path and file list filled in), in a Playwright page already
// signed in to the LMS as an admin. It attaches the local files to a hidden file input, then calls the LMS's own admin
// API from the page with the signed-in session, so no credentials or tokens pass through this script.
// Safe to re-run: courses and the path are matched by title, chapters and lessons by title within their course, and
// only what is missing is created. It never publishes and never sets a price.
async (page) => {
  const DIST = '__DIST__';
  const files = __FILES__;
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
    const { courses, path } = JSON.parse(await byPath['lms/courses.json'].text());
    const cats = (await api('GET', '/api/category?perPage=100')).data || [];
    const existing = (await api('GET', '/api/course/all?perPage=200&language=en')).data || [];
    const ids = {}; const summary = [];

    for (const course of courses) {
      const lang = course.language;
      let courseId = existing.find((c) => c.title === course.title)?.id;
      if (!courseId) {
        const category = cats.find((c) => c.title === course.category);
        if (!category) throw new Error(`no category ${course.category}`);
        const fd = new FormData(); fd.append('file', byPath[course.cover]); fd.append('resource', 'course');
        const up = await api('POST', '/api/file', fd);
        const created = await api('POST', '/api/course', {
          title: course.title, description: course.description, language: lang, categoryId: category.id, status: 'draft',
          thumbnailS3Key: up.fileKey ?? up.data?.fileKey, thumbnailPositionY: 50, learningOutcomes: course.learningOutcomes,
        });
        courseId = created.data.id; log.push(`course created: ${course.title}`);
        await api('PATCH', `/api/course/update-has-certificate/${courseId}`, { hasCertificate: !!course.hasCertificate });
      }
      ids[course.key] = courseId;
      const current = async () => (await api('GET', `/api/course/beta-course-by-id?id=${courseId}&language=${lang}`)).data;
      let state = await current();
      for (const ch of course.chapters) {
        let chapter = (state.chapters || []).find((c) => c.title === ch.title);
        if (!chapter) {
          const r = await api('POST', '/api/chapter/beta-create-chapter', { courseId, title: ch.title });
          log.push(`  chapter: ${ch.title}`); state = await current();
          chapter = state.chapters.find((c) => c.id === r.data.id);
        }
        for (const l of ch.lessons) {
          if ((chapter.lessons || []).some((x) => x.title === l.title)) continue;
          if (l.type === 'quiz') {
            await api('POST', '/api/lesson/beta-create-lesson/quiz', {
              chapterId: chapter.id, title: l.title, type: 'quiz', thresholdScore: l.thresholdScore,
              attemptsLimit: l.attemptsLimit, quizCooldownInHours: l.quizCooldownInHours, questions: l.questions,
            });
            log.push(`    quiz: ${l.title} (${l.questions.length})`);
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
          log.push(`    content: ${l.title} (${l.files.length} file${l.files.length === 1 ? '' : 's'})`);
        }
        state = await current();
      }
      summary.push({ title: course.title, id: courseId, status: state.status, hasCertificate: state.hasCertificate,
        chapters: state.chapters.length, lessons: state.chapters.reduce((n, c) => n + c.lessons.length, 0) });
    }

    // The learning path: create it as a draft if missing, then make its courses exactly path.courses, in order.
    const lpList = (await api('GET', '/api/learning-path?page=1&perPage=100&language=en')).data || [];
    let pathId = lpList.find((x) => x.title === path.title)?.id;
    if (!pathId) {
      const fd = new FormData();
      fd.append('language', path.language); fd.append('title', path.title); fd.append('description', path.description);
      fd.append('status', 'draft'); fd.append('includesCertificate', String(path.includesCertificate));
      fd.append('sequenceEnabled', String(path.sequenceEnabled)); fd.append('thumbnail', byPath[path.cover]);
      pathId = (await api('POST', '/api/learning-path', fd)).data.id; log.push(`path created: ${path.title}`);
    } else {
      // Keep an existing path's text and settings in step with the data; its status and price are left alone.
      const fd = new FormData();
      fd.append('language', path.language); fd.append('description', path.description);
      fd.append('includesCertificate', String(path.includesCertificate)); fd.append('sequenceEnabled', String(path.sequenceEnabled));
      await api('PATCH', `/api/learning-path/${pathId}`, fd); log.push(`path updated: ${path.title}`);
    }
    const want = path.courses.map((k) => ids[k]);
    let detail = (await api('GET', `/api/learning-path/${pathId}?language=en`)).data;
    const have = (detail.courses || []).map((c) => c.courseId);
    const missing = want.filter((id) => !have.includes(id));
    if (missing.length) { await api('POST', `/api/learning-path/${pathId}/courses`, { courseIds: missing }); log.push(`path: added ${missing.length} course(s)`); }
    await api('PATCH', `/api/learning-path/${pathId}/courses/reorder`, { courseIds: [...want, ...have.filter((id) => !want.includes(id))] });
    detail = (await api('GET', `/api/learning-path/${pathId}?language=en`)).data;

    return {
      courses: summary,
      path: { id: pathId, title: detail.title, status: detail.status, includesCertificate: detail.includesCertificate,
        sequenceEnabled: detail.sequenceEnabled, priceInCents: detail.priceInCents,
        courses: [...detail.courses].sort((a, b) => a.displayOrder - b.displayOrder).map((c) => c.title) },
      log,
    };
  }, files);
}
