/* =========================================================
   수행평가 일람표(NEIS '수행평가 강의실별 일람표') PDF 처리
   - parsePdf : 페이지마다 학생 1명 → 학번·이름·점수·비고칸 위치 추출
   - stampPdf : 비고칸에 서명 이미지 넣은 새 PDF 생성
   브라우저(pdf.js v3 + pdf-lib)와 Node 테스트 양쪽에서 씀
   ========================================================= */
(function (root) {
  const ROW_RE = /^(\d{1,2})\s*\/\s*(\d{1,2})$/;
  const NUM_RE = /^-?[\d,]+(\.\d+)?$/;
  const toNum = (s) => parseFloat(String(s).replace(/,/g, ''));

  // 비고칸 크기(pt) — 실제 칸은 약 49 x 14pt
  const SIG_MAX_W = 44;
  const SIG_MAX_H = 12.4;

  async function parsePdf(pdfjsLib, bytes, fileName) {
    const doc = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
    const out = { fileName, numPages: doc.numPages, grade: 3, subjects: null, pages: [], warnings: [] };

    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const items = tc.items
        .filter((it) => it.str && it.str.trim())
        .map((it) => ({
          s: it.str.trim(),
          x: it.transform[4],
          y: it.transform[5],
          w: it.width,
          fs: Math.hypot(it.transform[0], it.transform[1]),
        }));

      // 학년·학년도·학기·과목·강의실 (첫 페이지)
      const g = items.find((it) => /^(\d)학년$/.test(it.s));
      if (g) out.grade = +g.s[0];
      if (i === 1) {
        const yr = items.find((it) => /^\d{4}학년도$/.test(it.s));
        const sem = items.find((it) => /^\d학기$/.test(it.s));
        const course = items.find((it) => /^교과목\s*:/.test(it.s));
        const room = g && items.find((it) => Math.abs(it.y - g.y) < 1 && it.x > g.x && /^\d+$/.test(it.s));
        out.meta = {
          year: yr ? yr.s.replace('학년도', '') : '',
          sem: sem ? sem.s[0] : '',
          course: course ? course.s.split(':').pop().replace(/\(\d+\)\s*$/, '').trim() : '',
          room: room ? room.s : '',
        };
      }

      // 학생 행: '반/번호' 형식 글자
      const rowKey = items.find((it) => it.fs >= 6 && ROW_RE.test(it.s));
      if (!rowKey) { out.warnings.push(`${i}쪽: 학생 행을 찾지 못함`); continue; }
      const rowY = rowKey.y;
      const row = items
        .filter((it) => it.fs >= 6 && Math.abs(it.y - rowY) < 1.5)
        .sort((a, b) => a.x - b.x);
      const idx = row.indexOf(rowKey);
      const after = row.slice(idx + 1);
      const nameItem = after.find((it) => !NUM_RE.test(it.s));
      const nums = after.filter((it) => NUM_RE.test(it.s) && it.x > (nameItem ? nameItem.x : 0));
      if (!nameItem || nums.length < 2) { out.warnings.push(`${i}쪽: 이름/점수 인식 실패`); continue; }

      const scoreItems = nums.slice(0, -1);
      const totalItem = nums[nums.length - 1];

      // 비고 헤더
      const bigo = items.find((it) => it.s.replace(/\s/g, '') === '비고');
      if (!bigo) { out.warnings.push(`${i}쪽: '비고' 칸을 찾지 못함`); continue; }

      // 평가 항목명(첫 페이지에서 한 번만)
      if (!out.subjects) out.subjects = readSubjects(items, rowY, bigo, nameItem, scoreItems);

      const [, ban, num] = rowKey.s.match(ROW_RE);
      const sid = `${out.grade}${String(ban).padStart(2, '0')}${String(num).padStart(2, '0')}`;
      out.pages.push({
        pageIndex: i - 1,
        ban: +ban,
        num: +num,
        sid,
        name: nameItem.s,
        scores: scoreItems.map((it) => toNum(it.s)),
        total: toNum(totalItem.s),
        // 서명 넣을 칸의 중심(PDF 좌표, 왼쪽 아래 원점)
        sig: { cx: +(bigo.x + bigo.w / 2).toFixed(2), cy: +(rowY + rowKey.fs * 0.36).toFixed(2) },
      });
    }
    // 학번 다시 계산(학년이 뒤 페이지에서 인식되는 경우 대비)
    out.pages.forEach((p) => { p.sid = `${out.grade}${String(p.ban).padStart(2, '0')}${String(p.num).padStart(2, '0')}`; });
    return out;
  }

  function readSubjects(items, rowY, bigo, nameItem, scoreItems) {
    const top = bigo.y + 25;
    const left0 = nameItem.x + nameItem.w + 2;
    const bounds = [];
    let left = left0;
    for (const sc of scoreItems) {
      const right = sc.x + sc.w + 3;
      bounds.push([left, right]);
      left = right;
    }
    return bounds.map(([l, r]) => {
      const hs = items
        .filter((it) => it.y > rowY + 4 && it.y < top)
        .filter((it) => { const c = it.x + it.w / 2; return c > l && c <= r; })
        .sort((a, b) => b.y - a.y || a.x - b.x);
      const text = hs.map((h) => h.s).join('');
      const m = text.match(/만점\s*([\d.]+)/);
      const name = text.split('(')[0].replace(/\s+/g, ' ').trim();
      // 줄바꿈으로 붙은 글자 정리: "우리나라 맛집 홍보"
      return { name: name || '평가', max: m ? +m[1] : null };
    });
  }

  // sigMap: { [sid]: dataURL(PNG) }
  async function stampPdf(PDFLib, bytes, parsed, sigMap) {
    const pdf = await PDFLib.PDFDocument.load(bytes);
    const pages = pdf.getPages();
    let count = 0;
    for (const p of parsed.pages) {
      const sig = sigMap[p.sid];
      if (!sig) continue;
      const img = await pdf.embedPng(sig);
      const k = Math.min(SIG_MAX_W / img.width, SIG_MAX_H / img.height);
      const w = img.width * k, h = img.height * k;
      pages[p.pageIndex].drawImage(img, { x: p.sig.cx - w / 2, y: p.sig.cy - h / 2, width: w, height: h });
      count++;
    }
    return { bytes: await pdf.save(), count };
  }

  // 여러 PDF를 하나로
  async function mergePdfs(PDFLib, list) {
    const out = await PDFLib.PDFDocument.create();
    for (const b of list) {
      const src = await PDFLib.PDFDocument.load(b);
      const cp = await out.copyPages(src, src.getPageIndices());
      cp.forEach((pg) => out.addPage(pg));
    }
    return out.save();
  }

  // 여러 PDF에서 원하는 쪽만 골라 순서대로 한 파일로: picks = [[파일번호, 쪽번호], ...]
  async function pickPages(PDFLib, list, picks) {
    const out = await PDFLib.PDFDocument.create();
    const srcs = await Promise.all(list.map((b) => PDFLib.PDFDocument.load(b)));
    for (const [fi, pi] of picks) {
      const [pg] = await out.copyPages(srcs[fi], [pi]);
      out.addPage(pg);
    }
    return out.save();
  }

  const api = { parsePdf, stampPdf, mergePdfs, pickPages };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PDFCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
