/*
  File: admin/assets/js/storage-compress.js
  Purpose: Compress files that were stored before uploads were compressed.

  For each file: download -> compress -> upload as "<name>-c.<ext>" -> download
  the copy and check it opens -> point the database row to it -> delete the
  original. If a step fails the original stays and the new copy is removed. If
  the connection drops while saving the row, both files are kept, because the
  row may already point to the new copy.

  Dependencies: supabase.js, auth.js, storage-files.js, file-compress.js
*/
(function () {
  const MATERIALS = MathTuroFiles.BUCKET;
  const LESSON_PLANS = 'lesson-plans';
  const COMPRESSED_NAME = /-c\.[^.]+$/;

  let items = [];
  let running = false;

  const el = (id) => document.getElementById(id);
  const baseName = (path) => path.split('/').pop();
  const folderOf = (path) => path.split('/').slice(0, -1).join('/');
  const bucketApi = (bucket) => getSupabase().storage.from(bucket);

  function must({ data, error }) {
    if (error) throw error;
    return data;
  }

  // An update blocked by a policy returns no error, only zero rows.
  function mustUpdate(result) {
    if (!(must(result) || []).length) {
      throw Object.assign(new Error('The database record could not be updated'), { notSaved: true });
    }
  }

  // ─── Load ────────────────────────────────────────────────────────────
  async function loadItems() {
    const sb = getSupabase();
    const [presentations, modules, plans] = (await Promise.all([
      sb.from('presentations').select('id, title, file_path, file_size_bytes'),
      sb.from('modules').select('id, title, pdf_url, image_urls'),
      sb.from('lesson_plan_files').select('id, file_name, file_path, file_size')
    ])).map(must);

    const list = [];
    presentations.forEach((row) => list.push({
      bucket: MATERIALS, path: row.file_path, size: row.file_size_bytes, usedIn: 'Presentation: ' + row.title,
      save: (path, file) => sb.from('presentations')
        .update({ file_path: path, file_size_bytes: file.size, updated_at: new Date().toISOString() })
        .eq('id', row.id).eq('file_path', row.file_path).select('id').then(mustUpdate)
    }));
    modules.forEach((row) => {
      if (row.pdf_url) list.push({
        bucket: MATERIALS, path: MathTuroFiles.pathOf(row.pdf_url), usedIn: 'Module: ' + row.title,
        save: (path) => sb.from('modules').update({ pdf_url: publicUrl(MATERIALS, path) })
          .eq('id', row.id).eq('pdf_url', row.pdf_url).select('id').then(mustUpdate)
      });
      (row.image_urls || []).forEach((stored) => list.push({
        bucket: MATERIALS, path: MathTuroFiles.pathOf(stored), usedIn: 'Module: ' + row.title,
        save: async (path) => {
          // Read the list again: an earlier picture of this module may have changed it
          const current = must(await sb.from('modules').select('image_urls').eq('id', row.id).single()).image_urls || [];
          if (!current.includes(stored)) throw Object.assign(new Error('The module changed. Reload the page.'), { notSaved: true });
          const next = current.map((url) => (url === stored ? publicUrl(MATERIALS, path) : url));
          mustUpdate(await sb.from('modules').update({ image_urls: next }).eq('id', row.id).select('id'));
        }
      }));
    });
    plans.forEach((row) => list.push({
      bucket: LESSON_PLANS, path: row.file_path, size: row.file_size, usedIn: 'Lesson plan: ' + row.file_name,
      save: (path, file) => sb.from('lesson_plan_files')
        .update({ file_path: path, file_url: publicUrl(LESSON_PLANS, path), file_type: file.type, file_size: file.size })
        .eq('id', row.id).eq('file_path', row.file_path).select('id').then(mustUpdate)
    }));

    items = list.filter((item) => item.path); // external links have no stored file
    const uses = {};
    items.forEach((item) => { const key = item.bucket + '/' + item.path; uses[key] = (uses[key] || 0) + 1; });
    items.forEach((item) => {
      item.state = 'ready';
      if (COMPRESSED_NAME.test(item.path)) finish(item, 'done', 'Already compressed');
      else if (uses[item.bucket + '/' + item.path] > 1) finish(item, 'skipped', 'Used in more than one place, so it was left alone');
      else if (!MathTuroCompress.kindOf({ name: item.path, type: guessType(item.path) })) finish(item, 'skipped', 'This file type cannot be compressed');
    });
    await loadMissingSizes();
  }

  function publicUrl(bucket, path) {
    return bucketApi(bucket).getPublicUrl(path).data.publicUrl;
  }

  async function loadMissingSizes() {
    const folders = [...new Set(items.filter((i) => !i.size).map((i) => i.bucket + '|' + folderOf(i.path)))];
    for (const key of folders) {
      const [bucket, folder] = key.split('|');
      const { data } = await bucketApi(bucket).list(folder, { limit: 1000 });
      (data || []).forEach((object) => {
        items.filter((i) => i.bucket === bucket && i.path === (folder ? folder + '/' : '') + object.name)
          .forEach((i) => { i.size = object.metadata?.size; });
      });
    }
  }

  function guessType(path) {
    const ext = path.split('.').pop().toLowerCase();
    return {
      pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    }[ext] || '';
  }

  // ─── Compress one file ───────────────────────────────────────────────
  function finish(item, state, message) {
    item.state = state;
    item.message = message;
  }

  function saveToComputer(blob, name) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }

  async function compressItem(item) {
    const storage = bucketApi(item.bucket);
    finish(item, 'working', 'Working...');
    render();
    let newPath = '';
    let saving = false;
    try {
      const blob = must(await storage.download(item.path));
      item.size = blob.size;
      const original = new File([blob], baseName(item.path), { type: guessType(item.path) });
      const result = await MathTuroCompress.compress(original);
      if (!result.changed) { finish(item, 'skipped', result.note); return; }

      const ext = result.file.name.split('.').pop();
      const target = item.path.replace(/\.[^.]+$/, '') + '-c.' + ext;
      await storage.remove([target]); // leftover from an interrupted run, if any
      must(await storage.upload(target, result.file, { contentType: result.file.type, upsert: false }));
      newPath = target;

      const copy = must(await storage.download(target));
      if (copy.size !== result.size) throw new Error('The uploaded copy is incomplete');
      await MathTuroCompress.verify(copy, MathTuroCompress.kindOf(result.file));

      if (el('backupToggle').checked) saveToComputer(blob, original.name);
      saving = true;
      await item.save(target, result.file);
      saving = false;
      newPath = ''; // now in use: must not be rolled back

      const oldPath = item.path;
      item.path = target;
      item.size = result.size;
      item.saved = result.originalSize - result.size;
      const removed = await MathTuroFiles.removeFiles([oldPath], item.bucket);
      finish(item, removed ? 'done' : 'failed', MathTuroCompress.summary(result) + (removed ? '' : '. The original could not be deleted: ' + oldPath));
    } catch (error) {
      console.error('Compression failed:', item.path, error);
      if (saving && !error.notSaved) {
        item.needsReload = true;
        finish(item, 'failed', 'The connection was lost while saving. Both files were kept. Reload the page to check.');
        return;
      }
      if (newPath) await MathTuroFiles.removeFiles([newPath], item.bucket);
      finish(item, 'failed', 'Not changed: ' + (error.message || 'unknown error'));
    } finally {
      render();
    }
  }

  async function run(list) {
    if (running || !list.length) return;
    running = true;
    render();
    for (const item of list) await compressItem(item);
    running = false;
    render();
  }

  // ─── Screen ──────────────────────────────────────────────────────────
  function cell(text, className) {
    const td = document.createElement('td');
    td.className = 'py-3 pr-4 align-top ' + (className || '');
    td.textContent = text;
    return td;
  }

  function render() {
    const body = el('fileRows');
    body.textContent = '';
    items.forEach((item) => {
      const tr = document.createElement('tr');
      tr.className = 'border-b border-gray-100';
      const colour = { done: 'text-green-700', failed: 'text-red-700' }[item.state] || 'text-gray-600';
      tr.append(
        cell(baseName(item.path), 'break-all text-gray-800'),
        cell(item.usedIn, 'text-gray-700'),
        cell(item.size ? MathTuroCompress.formatSize(item.size) : 'Unknown', 'whitespace-nowrap'),
        cell(item.message || 'Not compressed yet', colour)
      );
      const action = cell('');
      if (item.state === 'ready' || item.state === 'failed') {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Compress';
        button.disabled = running || Boolean(item.saved || item.needsReload);
        button.className = 'px-3 py-1 border border-gray-300 rounded-lg font-medium hover:bg-gray-100 disabled:opacity-50';
        button.setAttribute('aria-label', 'Compress ' + baseName(item.path));
        button.addEventListener('click', () => run([item]));
        action.append(button);
      }
      tr.append(action);
      body.append(tr);
    });

    const ready = items.filter((i) => i.state === 'ready').length;
    const saved = items.reduce((sum, i) => sum + (i.saved || 0), 0);
    const total = items.reduce((sum, i) => sum + (i.size || 0), 0);
    el('summary').textContent = `${items.length} files, ${MathTuroCompress.formatSize(total)} in total. ${ready} left to check.`
      + (saved ? ` ${MathTuroCompress.formatSize(saved)} saved.` : '');
    el('compressAllBtn').disabled = running || !ready;
  }

  window.addEventListener('beforeunload', (event) => { if (running) event.preventDefault(); });

  document.addEventListener('DOMContentLoaded', async () => {
    const user = await checkAuthSession();
    if (!user || user.role !== 'admin') { redirectToLogin(); return; }
    el('compressAllBtn').addEventListener('click', () => {
      const ready = items.filter((i) => i.state === 'ready');
      if (confirm(`Compress ${ready.length} files and delete their originals from storage? This cannot be undone.`)) run(ready);
    });
    try {
      await loadItems();
      render();
    } catch (error) {
      console.error('Could not load files:', error);
      el('summary').textContent = 'Could not load the files: ' + (error.message || 'unknown error');
    }
  });
})();
