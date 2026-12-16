/*
  File: shared/js/storage-files.js
  Purpose: Open and delete files in the private learning-materials bucket.

  modules.pdf_url / image_urls hold a full ".../object/public/learning-materials/<path>"
  link (or a bare path on old rows). Those links stop working once the bucket is
  private, so pages turn them into short-lived signed links here.

  Dependencies: supabase.js
*/
(function () {
  const BUCKET = 'learning-materials';
  const SIGNED_URL_SECONDS = 3600;

  // Storage path inside the bucket, or '' when the value is an external link.
  function pathOf(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    if (/^https?:\/\//i.test(text)) {
      const match = text.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/learning-materials\/([^?#]+)/);
      return match ? decodeURIComponent(match[1]) : '';
    }
    return text.replace(/^\/+/, '').replace(/^learning-materials\//i, '');
  }

  // Signed links for a list of stored values, in the same order. External links
  // pass through; files the user may not open come back as ''.
  async function signedUrls(values) {
    const list = (values || []).map((value) => ({ value, path: pathOf(value) }));
    const paths = [...new Set(list.map((item) => item.path).filter(Boolean))];
    const byPath = {};
    if (paths.length) {
      const { data, error } = await getSupabase().storage.from(BUCKET).createSignedUrls(paths, SIGNED_URL_SECONDS);
      if (error) throw error;
      (data || []).forEach((row) => { if (row.signedUrl && !row.error) byPath[row.path] = row.signedUrl; });
    }
    return list.map((item) => (item.path ? byPath[item.path] || '' : String(item.value || '')));
  }

  // Replaces a module's stored links with signed ones (in memory only).
  async function signModule(module) {
    const images = module.image_urls || [];
    const [pdf, ...signedImages] = await signedUrls([module.pdf_url, ...images]);
    if (module.pdf_url) module.pdf_url = pdf;
    if (images.length) module.image_urls = signedImages.filter(Boolean);
    return module;
  }

  // Every file that belongs to a module, including its presentations.
  // Call this BEFORE deleting the module: its presentation rows go with it.
  async function moduleFiles(moduleId) {
    const sb = getSupabase();
    const [moduleRes, presRes] = await Promise.all([
      sb.from('modules').select('pdf_url, image_urls, cover_image_url').eq('id', moduleId).maybeSingle(),
      sb.from('presentations').select('file_path').eq('module_id', moduleId)
    ]);
    if (moduleRes.error) throw moduleRes.error;
    if (presRes.error) throw presRes.error;
    const row = moduleRes.data || {};
    return [...new Set([row.pdf_url, row.cover_image_url, ...(row.image_urls || []), ...(presRes.data || []).map((p) => p.file_path)]
      .map(pathOf).filter(Boolean))];
  }

  // Deletes files and reports whether all of them are gone. Storage returns no
  // error when a policy blocks a delete; it just leaves the file out of the result.
  async function removeFiles(paths, bucket) {
    if (!paths.length) return true;
    const { data, error } = await getSupabase().storage.from(bucket || BUCKET).remove(paths);
    if (error || (data || []).length < paths.length) {
      console.warn('Some stored files were not deleted:', paths, error || data);
      return false;
    }
    return true;
  }

  window.MathTuroFiles = { BUCKET, pathOf, signedUrls, signModule, moduleFiles, removeFiles };
})();
