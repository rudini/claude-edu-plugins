/**
 * assign-grading.js
 *
 * Generic tools for grading Moodle ASSIGNMENTS (mod/assign).
 * Parametrized by the cmid instead of hard-wired numbers, so the same commands
 * are reusable for any assignment (list submissions, inspect grades, download,
 * write points).
 *
 * Commands (wired into moodle-updater.js):
 *   assign-students <cmid>                  List participants + submission status
 *   assign-subs <cmid> [--all] [--user id]  Download submissions (online text + files)
 *   assign-grades <cmid> [--user id]        Read the current grade per participant
 *   assign-submit <cmid> --from <json>      Write points + comments (dry-run by default)
 *
 * Expects the `moodle` helpers from moodle-updater.js:
 *   { moodleFetch, MOODLE_URL, COURSE_ID }
 *
 * Output directory: MOODLE_OUTPUT_DIR (env) > PLUGIN_DATA_DIR/output > ./output (cwd).
 */

import { JSDOM } from 'jsdom';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { resolve, basename, extname, join } from 'path';

const OUT = process.env.MOODLE_OUTPUT_DIR
  ? resolve(process.env.MOODLE_OUTPUT_DIR)
  : process.env.PLUGIN_DATA_DIR
    ? resolve(process.env.PLUGIN_DATA_DIR, 'output')
    : resolve(process.cwd(), 'output');

/** Filename-safe slug (covers Swiss/Balkan special characters). */
function slug(s) {
  return String(s).toLowerCase()
    .replace(/ž/g, 'z').replace(/š/g, 's').replace(/ć/g, 'c').replace(/č/g, 'c').replace(/đ/g, 'd')
    .replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Default output path for a command: output/<name>-<cmid>.json (override via --out). */
function outPath(out, name, cmid) {
  return out ? resolve(out) : join(OUT, `${name}-${cmid}.json`);
}

function encode(fields) {
  return fields.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

/** Format points as a Moodle grade (comma decimal separator, 2 decimals). */
function fmtGrade(points) {
  return Number(points).toFixed(2).replace('.', ',');
}

// --- Command: assign-students --------------------------------------------

/**
 * Read participants + submission status from the grading overview.
 * @returns {Array<{userid,name,submitted,statusText}>}
 */
export async function cmdAssignStudents(params, moodle) {
  const { cmid, out, perpage = 200, quiet = false } = params;
  const { moodleFetch, MOODLE_URL } = moodle;

  mkdirSync(OUT, { recursive: true });
  const url = `${MOODLE_URL}/mod/assign/view.php?id=${cmid}&action=grading&perpage=${perpage}`;
  const r = await moodleFetch(url);
  const html = await r.text();
  const doc = new JSDOM(html).window.document;

  const rows = doc.querySelectorAll('table.generaltable tbody tr, table tbody tr');
  const seen = new Set();
  const subs = [];
  for (const row of rows) {
    const userLink = row.querySelector('a[href*="user/view.php"]');
    if (!userLink) continue;
    const m = userLink.getAttribute('href').match(/id=(\d+)/);
    if (!m) continue;
    const userid = m[1];
    if (seen.has(userid)) continue;
    seen.add(userid);
    const name = userLink.textContent.trim().replace(/^[A-Z]{2}/, '').trim();
    const submitted = row.querySelector('.submissionstatussubmitted') !== null;
    const statusCell = row.querySelector('td.c2, td.c3');
    const statusText = statusCell ? statusCell.textContent.trim() : '';
    subs.push({ userid, name, submitted, statusText });
  }

  const dest = outPath(out, 'assign-students', cmid);
  writeFileSync(dest, JSON.stringify(subs, null, 2));
  if (!quiet) {
    console.log(`Participants: ${subs.length} (submissions: ${subs.filter(s => s.submitted).length})`);
    console.log(`Saved: ${dest}`);
  }
  return subs;
}

/** Load the participant list; fetch it automatically via assign-students if missing. */
async function ensureStudents(cmid, out, moodle) {
  const dest = outPath(out, 'assign-students', cmid);
  if (existsSync(dest)) return JSON.parse(readFileSync(dest, 'utf-8'));
  console.log(`Participant list missing (${dest}) — fetching automatically...`);
  return cmdAssignStudents({ cmid, out: dest, quiet: true }, moodle);
}

// --- Command: assign-subs ------------------------------------------------

/**
 * Download submissions: online text (HTML + TXT) and file attachments,
 * plus metadata (lateness, modified date). Files land in
 * output/assign-subs-<cmid>/.
 */
export async function cmdAssignSubs(params, moodle) {
  const { cmid, out, all = false, user = null } = params;
  const { moodleFetch, MOODLE_URL } = moodle;

  const students = await ensureStudents(cmid, params.studentsOut, moodle);
  let targets = all ? students : students.filter(s => s.submitted);
  if (user) targets = targets.filter(s => String(s.userid) === String(user));
  console.log(`Processing ${targets.length} submission(s).`);

  const fileDir = join(OUT, `assign-subs-${cmid}`);
  mkdirSync(fileDir, { recursive: true });

  const results = [];
  for (const s of targets) {
    const baseName = `sub-${s.userid}-${slug(s.name)}`;
    console.log(`\n=== ${s.userid} ${s.name} ===`);
    const r = await moodleFetch(`${MOODLE_URL}/mod/assign/view.php?id=${cmid}&rownum=0&action=grade&userid=${s.userid}`);
    const html = await r.text();
    const doc = new JSDOM(html).window.document;

    // 1) Online text
    let onlineHtml = null, onlineText = '';
    const onlineSelectors = [
      '[id*="assignsubmission_onlinetext"] .no-overflow',
      '.assignsubmission_onlinetext .no-overflow',
      '[data-region="onlinetextsummary"] .no-overflow',
    ];
    for (const sel of onlineSelectors) {
      const el = doc.querySelector(sel);
      if (el && el.textContent.trim().length > 0) { onlineHtml = el.innerHTML.trim(); break; }
    }
    if (!onlineHtml) {
      // Fallback: the "Online text" label followed by the content.
      const divs = [...doc.querySelectorAll('div')];
      for (let i = 0; i < divs.length; i++) {
        // 'Texteingabe online' matches the German Moodle UI label ("Online text")
        if ((divs[i].textContent || '').trim() === 'Texteingabe online' && divs[i + 1]) {
          onlineHtml = (divs[i + 1].innerHTML || '').trim();
          break;
        }
      }
    }
    if (onlineHtml) {
      onlineText = onlineHtml.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim();
      writeFileSync(join(fileDir, `${baseName}-online.html`), onlineHtml);
      writeFileSync(join(fileDir, `${baseName}-online.txt`), onlineText);
      console.log(`  Online text: ${onlineText.length} chars`);
    }

    // 2) File attachments
    const fileLinks = [...doc.querySelectorAll('a[href*="pluginfile.php"]')]
      .map(a => ({ href: a.getAttribute('href'), text: a.textContent.trim() }))
      .filter(l => l.href.includes('assignsubmission_file/submission_files'));
    const savedFiles = [];
    for (const f of fileLinks) {
      const name = f.text || basename(f.href);
      const ext = extname(name) || '';
      const fname = `${baseName}-${slug(basename(name, ext))}${ext}`;
      const fr = await moodleFetch(f.href);
      const buf = Buffer.from(await fr.arrayBuffer());
      writeFileSync(join(fileDir, fname), buf);
      savedFiles.push(fname);
      console.log(`  File: ${fname} (${buf.length} bytes)`);
    }

    // 3) Metadata: lateness + modified date. These match the GERMAN Moodle UI;
    //    on other-language instances the fields stay empty and the rest still works.
    const allText = doc.body.textContent.replace(/\s+/g, ' ');
    const isLate = /nach dem Abgabeende/.test(allText);
    const timingMatch = allText.match(/[^.]*?(?:vor|nach) dem Abgabeende/);
    const timingText = timingMatch ? timingMatch[0].trim().slice(-120) : '';
    const modifiedMatch = allText.match(/Zuletzt geändert\s+([A-ZÀ-ſ][a-zÀ-ſ]+,?\s*\d+\.\s*\w+\s*\d{4},\s*\d+:\d+)/);
    const modifiedOn = modifiedMatch ? modifiedMatch[1] : null;

    if (!onlineHtml && savedFiles.length === 0) {
      writeFileSync(join(fileDir, `${baseName}-grade-page.html`), html);
      console.log(`  No submission found — raw page saved.`);
    }

    results.push({ userid: s.userid, name: s.name, onlineText, files: savedFiles, isLate, timingText, modifiedOn });
  }

  const dest = outPath(out, 'assign-subs', cmid);
  writeFileSync(dest, JSON.stringify(results, null, 2));
  console.log(`\nSaved: ${dest}  (files in ${fileDir}/)`);
  return results;
}

// --- Command: assign-grades ----------------------------------------------

/** Read the current grade (points field, sesskey, max) per participant. */
export async function cmdAssignGrades(params, moodle) {
  const { cmid, out, user = null } = params;
  const { moodleFetch, MOODLE_URL } = moodle;

  const students = await ensureStudents(cmid, params.studentsOut, moodle);
  let targets = user ? students.filter(s => String(s.userid) === String(user)) : students;

  const results = [];
  for (const s of targets) {
    const r = await moodleFetch(`${MOODLE_URL}/mod/assign/view.php?id=${cmid}&rownum=0&action=grade&userid=${s.userid}`);
    const doc = new JSDOM(await r.text()).window.document;

    const gradeInput = doc.querySelector('input[name="grade"]');
    const currentGradeInput = gradeInput ? gradeInput.getAttribute('value') : null;
    const maxGrade = gradeInput?.getAttribute('max') ?? gradeInput?.getAttribute('data-maxgrade') ?? null;
    const currentGrade = doc.querySelector('.currentgrade')?.textContent?.trim() ?? null;
    const sesskey = doc.querySelector('input[name="sesskey"]')?.getAttribute('value') ?? null;
    const errorBox = doc.querySelector('.alert-danger, .errormessage');
    const errorText = errorBox ? errorBox.textContent.trim().replace(/\s+/g, ' ').slice(0, 200) : null;

    console.log(`${s.name} (${s.userid}) submitted=${s.submitted} grade="${currentGradeInput ?? currentGrade}" max=${maxGrade} sesskey=${sesskey ? 'ok' : 'null'}${errorText ? ' error=' + errorText : ''}`);
    results.push({ userid: s.userid, name: s.name, submitted: s.submitted, currentGradeInput, currentGrade, maxGrade, sesskey, errorText });
  }

  const dest = outPath(out, 'assign-grades', cmid);
  writeFileSync(dest, JSON.stringify(results, null, 2));
  console.log(`\nSaved: ${dest}`);
  return results;
}

// --- Command: assign-submit ----------------------------------------------

/**
 * Write points + comment to Moodle. Reads a generic grade list (`--from`) in the
 * format [{ userid, name, points, comment }]. Dry-run by default; with --live it
 * actually writes. --user restricts to a single person.
 */
export async function cmdAssignSubmit(params, moodle) {
  const { cmid, from, out, user = null, live = false } = params;
  const { moodleFetch, MOODLE_URL, COURSE_ID } = moodle;

  if (!from) throw new Error('assign-submit requires --from <grades.json> ([{ userid, name, points, comment }])');
  let grades = JSON.parse(readFileSync(resolve(from), 'utf-8'));
  if (!Array.isArray(grades)) {
    throw new Error('The --from file must be a JSON array: [{ userid, name, points, comment }]');
  }
  if (user) grades = grades.filter(g => String(g.userid) === String(user));

  console.log(`Mode: ${live ? 'LIVE' : 'DRY-RUN'}`);
  console.log(`Grade list: ${grades.length} entr${grades.length === 1 ? 'y' : 'ies'} (source: ${from})\n`);

  const results = [];
  for (const g of grades) {
    if (g.userid == null) { console.log(`! Entry without userid skipped: ${JSON.stringify(g)}`); continue; }
    const gradeStr = g.gradeStr ?? (g.points != null ? fmtGrade(g.points) : null);
    if (gradeStr == null) { console.log(`! ${g.name ?? g.userid}: neither points nor gradeStr — skipped`); continue; }
    const comment = g.comment ?? '';

    // 1) Load the grading page: sesskey + comment context
    const r1 = await moodleFetch(`${MOODLE_URL}/mod/assign/view.php?id=${cmid}&rownum=0&action=grade&userid=${g.userid}`);
    const doc1 = new JSDOM(await r1.text()).window.document;
    const sesskey = doc1.querySelector('input[name="sesskey"]')?.getAttribute('value');
    if (!sesskey) {
      console.log(`✗ ${g.name ?? g.userid}: no sesskey (session expired?)`);
      results.push({ userid: g.userid, name: g.name, status: 'error', reason: 'no sesskey' });
      continue;
    }

    let commentContext = null, commentItemid = null, commentComponent = null, commentArea = null;
    const commentLink = [...doc1.querySelectorAll('a[href*="nonjscomment=1"]')].map(a => a.getAttribute('href'))[0];
    if (commentLink) {
      const u = new URL(commentLink, MOODLE_URL);
      commentContext = u.searchParams.get('comment_context');
      commentItemid = u.searchParams.get('comment_itemid');
      commentComponent = u.searchParams.get('comment_component');
      commentArea = u.searchParams.get('comment_area');
    }

    if (!live) {
      console.log(`[DRY-RUN] ${g.name ?? g.userid} (${g.userid}) -> ${gradeStr}${comment ? `  // ${comment.slice(0, 80)}` : ''}`);
      results.push({ userid: g.userid, name: g.name, status: 'dry-run', grade: gradeStr, comment });
      continue;
    }

    // 2) Write the points
    const gradeBody = encode([
      ['id', String(cmid)],
      ['rownum', '0'],
      ['useridlistid', ''],
      ['attemptnumber', '-1'],
      ['ajax', '0'],
      ['userid', g.userid],
      ['action', 'submitgrade'],
      ['sesskey', sesskey],
      [`_qf__mod_assign_grade_form_${g.userid}`, '1'],
      ['grade', gradeStr],
      ['sendstudentnotifications', '0'],
      // 'Änderungen speichern' is the German Moodle save-button value (only its presence matters)
      ['savegrade', 'Änderungen speichern'],
    ]);
    await (await moodleFetch(`${MOODLE_URL}/mod/assign/view.php`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: gradeBody,
    })).text();

    // 3) Verify
    const r3 = await moodleFetch(`${MOODLE_URL}/mod/assign/view.php?id=${cmid}&rownum=0&action=grade&userid=${g.userid}`);
    const doc3 = new JSDOM(await r3.text()).window.document;
    const verifyGradeInput = doc3.querySelector('input[name="grade"]')?.getAttribute('value');
    const verifyCurrentGrade = doc3.querySelector('.currentgrade')?.textContent?.trim();
    const gradeSaved = verifyGradeInput === gradeStr || verifyCurrentGrade === gradeStr;

    // 4) Write the comment (only if context is available + text is set)
    let commentStatus = 'skipped', commentCount = null;
    if (comment && commentContext && commentItemid && commentComponent && commentArea) {
      const commentBody = encode([
        ['sesskey', sesskey],
        ['action', 'add'],
        ['client_id', `auto-${g.userid}`],
        ['itemid', commentItemid],
        ['area', commentArea],
        ['courseid', String(COURSE_ID)],
        ['contextid', commentContext],
        ['component', commentComponent],
        ['content', comment],
      ]);
      const cr = await moodleFetch(`${MOODLE_URL}/comment/comment_ajax.php`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: commentBody,
      });
      const crText = await cr.text();
      commentStatus = crText.startsWith('{') ? 'added' : `failed (${crText.slice(0, 80)})`;
      const r4 = await moodleFetch(`${MOODLE_URL}/mod/assign/view.php?id=${cmid}&rownum=0&action=grade&userid=${g.userid}`);
      commentCount = new JSDOM(await r4.text()).window.document.querySelector('.comment-link-count')?.textContent?.trim() ?? null;
    }

    const tag = gradeSaved ? '✓' : '✗';
    console.log(`${tag} ${g.name ?? g.userid} (${g.userid}) grade=${gradeStr} verify="${verifyGradeInput}" comment=${commentStatus}`);
    results.push({
      userid: g.userid, name: g.name, status: gradeSaved ? 'saved' : 'failed',
      grade: gradeStr, verifyGradeInput, verifyCurrentGrade, commentStatus, commentCount,
    });

    await new Promise(res => setTimeout(res, 300));
  }

  const dest = outPath(out, 'assign-submit', cmid);
  writeFileSync(dest, JSON.stringify(results, null, 2));
  console.log(`\nSaved: ${dest}`);
  if (!live) console.log('DRY RUN — nothing written. Run with --live to apply.');
  return results;
}
