import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, signInWithEmailAndPassword, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc, collection, getDocs, query, orderBy, limit, serverTimestamp, Timestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { DEFAULT_FIREBASE_CONFIG } from "./firebase-config.js";
import { BUNDLED_DIVISIONS } from "./bundled_seed.js";

const $ = (id) => document.getElementById(id);

function getConfig() {
  const saved = localStorage.getItem("pict_fb_cfg");
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed.apiKey && parsed.projectId) return parsed;
    } catch (_) {}
  }
  return DEFAULT_FIREBASE_CONFIG;
}

function notice(msg, isError = false) {
  const el = $("globalNotice");
  el.textContent = msg;
  el.style.borderLeft = `4px solid ${isError ? "var(--danger)" : "var(--success)"}`;
  el.classList.remove("hidden");
}

// Populate division selector 1..13
for (let i = 1; i <= 13; i++) {
  const opt = document.createElement("option");
  opt.value = String(i);
  opt.textContent = `FY-${i}`;
  $("divSelect").appendChild(opt);
}

// Tab switching
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    btn.classList.add("active");
    $(btn.dataset.tab).classList.remove("hidden");
  });
});

$("saveCfgBtn").addEventListener("click", () => {
  const cfg = {
    apiKey: $("cfgApiKey").value.trim(),
    authDomain: $("cfgAuthDomain").value.trim(),
    projectId: $("cfgProjectId").value.trim(),
    appId: $("cfgAppId").value.trim()
  };
  localStorage.setItem("pict_fb_cfg", JSON.stringify(cfg));
  location.reload();
});

const cfg = getConfig();
if (!cfg.apiKey || !cfg.projectId) {
  notice("Enter your Firebase Web Config in the login card to connect.", true);
} else {
  const app = initializeApp(cfg);
  const auth = getAuth(app);
  const db = getFirestore(app);
  let isAdminUser = false;
  let isClassRepUser = false;
  let currentVersion = 0;

  $("emailLoginBtn").addEventListener("click", async () => {
    try {
      await signInWithEmailAndPassword(auth, $("loginEmail").value.trim(), $("loginPass").value);
    } catch (e) {
      notice(e.message, true);
    }
  });

  $("googleLoginBtn").addEventListener("click", async () => {
    try {
      await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (e) {
      notice(e.message, true);
    }
  });

  $("signOutBtn").addEventListener("click", () => signOut(auth));

  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      $("authStatus").textContent = "Not signed in";
      $("loginCard").classList.remove("hidden");
      $("dashboard").classList.add("hidden");
      $("signOutBtn").classList.add("hidden");
      return;
    }
    let adminSnap = null;
    let crSnap = null;
    let roleErr = null;
    try {
      adminSnap = await getDoc(doc(db, "admins", user.uid));
    } catch (e) {
      roleErr = e;
    }
    try {
      crSnap = await getDoc(doc(db, "class_reps", user.uid));
    } catch (e) {
      if (!roleErr) roleErr = e;
    }

    isAdminUser = !!(adminSnap?.exists() && adminSnap.data().active === true);
    isClassRepUser = !!(crSnap?.exists() && crSnap.data().active === true);

    if (!isAdminUser && !isClassRepUser) {
      $("authStatus").textContent = `Signed in as ${user.email} (UID: ${user.uid})`;
      const detail = roleErr
        ? `Firestore read error: ${roleErr.message}`
        : `Add Firestore doc admins/${user.uid} with field active = true (boolean).`;
      notice(`No active admin/CR role for UID ${user.uid}. ${detail}`, true);
      $("signOutBtn").classList.remove("hidden");
      return;
    }

    $("authStatus").textContent = `${user.email} (${isAdminUser ? "Admin" : "Class Rep"})`;
    $("loginCard").classList.add("hidden");
    $("dashboard").classList.remove("hidden");
    $("signOutBtn").classList.remove("hidden");

    await refreshMeta();
    await loadDivision();
    await loadCalendar();
    await loadOffices();
    await loadChangelog();
    await loadAnnouncements();
    await loadAssignments();
    if (isAdminUser) {
      await loadResources();
      await loadUsageLogs();
      await loadAppUpdate();
    }
  });

  async function refreshMeta() {
    const meta = await getDoc(doc(db, "timetable", "meta"));
    currentVersion = meta.exists() ? (meta.data().version || 0) : 0;
    $("currentMetaBadge").textContent = `Live Version: v${currentVersion}`;
  }

  function validateDivisionText(raw, expectedId) {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.some((l) => l.startsWith(`D ${expectedId}|`))) {
      return `Missing or mismatched header 'D ${expectedId}|Coordinator'`;
    }
    if (!lines.some((l) => l.startsWith("G "))) {
      return `Division ${expectedId} has no batches (missing 'G ' lines)`;
    }
    if (!lines.some((l) => l.startsWith("T "))) {
      return `Division ${expectedId} has no course/teacher lines (missing 'T ' lines)`;
    }
    if (!lines.some((l) => /^(MON|TUE|WED|THU|FRI)\s/.test(l))) {
      return `Division ${expectedId} has no weekday classes (MON-FRI)`;
    }
    const timeRx = /^([01]\d|2[0-3])[0-5]\d$/;
    const days = new Set(["MON", "TUE", "WED", "THU", "FRI", "SAT"]);
    for (const l of lines) {
      const tag = l.split(" ")[0];
      if (days.has(tag)) {
        const parts = l.split(" ");
        if (parts.length < 4 || !timeRx.test(parts[1]) || !timeRx.test(parts[2]) || parts[1] >= parts[2]) {
          return `Invalid slot line: ${l}`;
        }
      }
    }
    return null;
  }

  async function loadDivision() {
    const id = $("divSelect").value;
    const snap = await getDoc(doc(db, "timetable_divisions", id));
    const text = (snap.exists() && snap.data().rawText) ? snap.data().rawText : (BUNDLED_DIVISIONS[id] || "");
    $("divRawText").value = text;
    renderSlotsTable();
  }

  function parseSlotsFromRaw(raw) {
    const days = new Set(["MON", "TUE", "WED", "THU", "FRI"]);
    const headers = [];
    const slots = [];
    for (const line of raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      const parts = line.split(/\s+/);
      if (days.has(parts[0]) && parts.length >= 4) {
        const day = parts[0];
        const start = parts[1].slice(0, 2) + ":" + parts[1].slice(2, 4);
        const end = parts[2].slice(0, 2) + ":" + parts[2].slice(2, 4);
        const type = parts[3];
        const rest = parts.slice(4).join(" ");
        let subject = rest;
        let room = "";
        if (type === "L") {
          const sp = rest.indexOf(" ");
          if (sp > 0) {
            subject = rest.slice(0, sp);
            room = rest.slice(sp + 1);
          }
        }
        slots.push({ day, start, end, type, subject, room });
      } else {
        headers.push(line);
      }
    }
    return { headers, slots };
  }

  function buildRawFromSlots(headers, slots) {
    const dayOrder = { MON: 0, TUE: 1, WED: 2, THU: 3, FRI: 4 };
    const sorted = [...slots].sort((a, b) => (dayOrder[a.day] - dayOrder[b.day]) || a.start.localeCompare(b.start));
    const lines = [...headers];
    for (const s of sorted) {
      const st = s.start.replace(":", "");
      const en = s.end.replace(":", "");
      if (s.type === "S") lines.push(`${s.day} ${st} ${en} S`);
      else if (s.type === "L") lines.push(`${s.day} ${st} ${en} L ${s.subject}${s.room ? " " + s.room : ""}`);
      else lines.push(`${s.day} ${st} ${en} ${s.type} ${s.subject}`.trim());
    }
    return lines.join("\n");
  }

  function renderSlotsTable() {
    const { headers, slots } = parseSlotsFromRaw($("divRawText").value);
    const body = $("slotsTableBody");
    body.innerHTML = "";
    slots.forEach((s, idx) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${s.day}</td><td>${s.start} – ${s.end}</td><td><span class="badge">${s.type}</span></td><td>${s.subject || "-"}</td><td>${s.room || "-"}</td><td></td>`;
      const del = document.createElement("button");
      del.className = "danger";
      del.textContent = "Remove";
      del.onclick = () => {
        slots.splice(idx, 1);
        $("divRawText").value = buildRawFromSlots(headers, slots);
        renderSlotsTable();
      };
      tr.lastChild.appendChild(del);
      body.appendChild(tr);
    });
  }

  $("divRawText").addEventListener("input", renderSlotsTable);

  $("addSlotBtn").addEventListener("click", () => {
    const { headers, slots } = parseSlotsFromRaw($("divRawText").value);
    const start = $("slotStart").value.trim();
    const end = $("slotEnd").value.trim();
    if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end) || start >= end) {
      return notice("Enter valid HH:MM start and end times (start < end).", true);
    }
    slots.push({
      day: $("slotDay").value,
      start,
      end,
      type: $("slotType").value,
      subject: $("slotPayload").value.trim(),
      room: $("slotRoom").value.trim()
    });
    $("divRawText").value = buildRawFromSlots(headers, slots);
    renderSlotsTable();
    $("slotPayload").value = "";
    $("slotRoom").value = "";
  });

  $("loadBundledDivBtn").addEventListener("click", () => {
    const id = $("divSelect").value;
    $("divRawText").value = BUNDLED_DIVISIONS[id] || "";
    renderSlotsTable();
    notice(`Loaded bundled default for FY-${id} (not yet published).`);
  });

  // Excel CSV Export & Import
  $("exportCsvBtn").addEventListener("click", () => {
    const id = $("divSelect").value;
    const { slots } = parseSlotsFromRaw($("divRawText").value);
    const rows = [["Day", "Start", "End", "Type", "SubjectOrBatches", "Room"]];
    for (const s of slots) {
      rows.push([s.day, s.start, s.end, s.type, s.subject, s.room].map((v) => `"${String(v || "").replace(/"/g, '""')}"`));
    }
    const csv = rows.map((r) => r.join(",")).join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `FY-${id}_timetable.csv`;
    a.click();
  });

  $("importCsvFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const { headers } = parseSlotsFromRaw($("divRawText").value);
    const newSlots = [];
    for (let i = 0; i < lines.length; i++) {
      if (i === 0 && lines[i].toLowerCase().startsWith("day,")) continue;
      const cols = lines[i].match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g)?.map((c) => c.replace(/^"|"$/g, "").replace(/""/g, '"').trim()) || lines[i].split(",").map((c) => c.trim());
      if (cols.length < 4) continue;
      newSlots.push({
        day: cols[0].toUpperCase(),
        start: cols[1],
        end: cols[2],
        type: cols[3].toUpperCase(),
        subject: cols[4] || "",
        room: cols[5] || ""
      });
    }
    $("divRawText").value = buildRawFromSlots(headers, newSlots);
    renderSlotsTable();
    notice(`Imported ${newSlots.length} slots from ${file.name}. Review and click Publish Division Update.`);
    e.target.value = "";
  });

  // Seed all 13 divisions from bundled
  $("seedAllBtn").addEventListener("click", async () => {
    if (!confirm("Upload all 13 bundled divisions (FY-1 to FY-13) to Firestore? This will overwrite any existing division docs.")) return;
    const nextVer = currentVersion + 1;
    const note = "Initial seed from bundled timetable";
    for (let id = 1; id <= 13; id++) {
      await setDoc(doc(db, "timetable_divisions", String(id)), {
        id, version: nextVer, rawText: BUNDLED_DIVISIONS[String(id)], changeNote: note, updatedAt: serverTimestamp()
      });
    }
    await setDoc(doc(db, "timetable", "meta"), {
      version: nextVer, changeNote: note, updatedBy: auth.currentUser.email, updatedAt: serverTimestamp()
    });
    await refreshMeta();
    await loadDivision();
    notice(`Seeded all 13 divisions as v${nextVer}!`);
  });

  // Export all 13 divisions as JSON for AI / ChatGPT
  $("exportAllJsonBtn").addEventListener("click", async () => {
    const out = {};
    for (let id = 1; id <= 13; id++) {
      const snap = await getDoc(doc(db, "timetable_divisions", String(id)));
      out[String(id)] = (snap.exists() && snap.data().rawText) ? snap.data().rawText : BUNDLED_DIVISIONS[String(id)];
    }
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "pict_timetable_all.json";
    a.click();
  });

  // Bulk AI file import (.json or .txt)
  let pendingBulkDivs = null;
  $("importAiFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    try {
      const parsed = {};
      if (file.name.endsWith(".json")) {
        const obj = JSON.parse(text);
        if (Array.isArray(obj)) {
          if (obj.length === 0) throw new Error("Empty JSON array.");
          if (!confirm(`Detected ${obj.length} class assignments in ${file.name}. Publish them to Class Assignments?`)) {
            e.target.value = "";
            return;
          }
          let count = 0;
          for (const item of obj) {
            if (!item.title || !item.subject || !item.deadlineEpochMs) continue;
            await addDoc(collection(db, "class_assignments"), {
              title: String(item.title).slice(0, 120),
              subject: String(item.subject).toUpperCase().slice(0, 16),
              description: String(item.description || "").slice(0, 2000),
              deadlineEpochMs: Number(item.deadlineEpochMs),
              targetType: item.targetType || "all",
              targetValue: item.targetValue || null,
              deleted: false,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
              createdBy: auth.currentUser.email
            });
            count++;
          }
          await loadAssignments();
          notice(`Published ${count} class assignments from ${file.name}!`);
          e.target.value = "";
          return;
        }
        for (const [k, v] of Object.entries(obj)) {
          const id = Number(k);
          if (id >= 1 && id <= 13 && typeof v === "string") {
            const err = validateDivisionText(v, id);
            if (err) throw new Error(`FY-${id}: ${err}`);
            parsed[String(id)] = v.trim();
          }
        }
      } else {
        const id = Number($("divSelect").value);
        const err = validateDivisionText(text, id);
        if (err) throw new Error(err);
        parsed[String(id)] = text.trim();
      }
      const keys = Object.keys(parsed);
      if (keys.length === 0) throw new Error("No valid division entries (1-13) found in file.");
      pendingBulkDivs = parsed;
      $("bulkImportMsg").textContent = `Validated ${keys.length} division(s) from ${file.name}: FY-${keys.join(", FY-")}`;
      $("bulkImportPreview").classList.remove("hidden");
    } catch (err) {
      notice(`Import failed: ${err.message}`, true);
    }
    e.target.value = "";
  });

  $("cancelBulkBtn").addEventListener("click", () => {
    pendingBulkDivs = null;
    $("bulkImportPreview").classList.add("hidden");
  });

  $("publishBulkBtn").addEventListener("click", async () => {
    if (!pendingBulkDivs) return;
    const note = $("bulkChangeNote").value.trim() || "Bulk timetable update";
    const nextVer = currentVersion + 1;
    const keys = Object.keys(pendingBulkDivs);
    for (const k of keys) {
      await setDoc(doc(db, "timetable_divisions", k), {
        id: Number(k), version: nextVer, rawText: pendingBulkDivs[k], changeNote: note, updatedAt: serverTimestamp()
      });
    }
    await setDoc(doc(db, "timetable", "meta"), {
      version: nextVer, changeNote: note, updatedBy: auth.currentUser.email, updatedAt: serverTimestamp()
    });
    await addDoc(collection(db, "timetable_changelog"), {
      version: nextVer,
      scope: `Bulk (${keys.map((k) => "FY-" + k).join(", ")})`,
      changeNote: note,
      updatedBy: auth.currentUser.email,
      updatedAt: serverTimestamp(),
      snapshot: { divisionId: Number(keys[0]), rawText: pendingBulkDivs[keys[0]] }
    });
    pendingBulkDivs = null;
    $("bulkImportPreview").classList.add("hidden");
    await refreshMeta();
    await loadDivision();
    await loadChangelog();
    notice(`Published ${keys.length} division(s) as v${nextVer}!`);
  });

  $("divSelect").addEventListener("change", loadDivision);
  $("loadDivBtn").addEventListener("click", loadDivision);

  $("validateDivBtn").addEventListener("click", () => {
    const err = validateDivisionText($("divRawText").value, $("divSelect").value);
    const box = $("ttPreviewBox");
    box.classList.remove("hidden");
    box.textContent = err ? `Validation failed: ${err}` : "Validation passed! Ready to publish.";
  });

  $("publishDivBtn").addEventListener("click", async () => {
    const id = Number($("divSelect").value);
    const rawText = $("divRawText").value.trim();
    const changeNote = $("ttChangeNote").value.trim();
    if (!changeNote) return notice("Please enter a change note.", true);
    const err = validateDivisionText(rawText, id);
    if (err) return notice(err, true);

    const nextVer = currentVersion + 1;
    await setDoc(doc(db, "timetable_divisions", String(id)), {
      id, version: nextVer, rawText, changeNote, updatedAt: serverTimestamp()
    });
    await setDoc(doc(db, "timetable", "meta"), {
      version: nextVer, changeNote, updatedBy: auth.currentUser.email, updatedAt: serverTimestamp()
    });
    await addDoc(collection(db, "timetable_changelog"), {
      version: nextVer,
      scope: `FY-${id}`,
      changeNote,
      updatedBy: auth.currentUser.email,
      updatedAt: serverTimestamp(),
      snapshot: { divisionId: id, rawText }
    });
    await refreshMeta();
    await loadChangelog();
    notice(`Published FY-${id} as v${nextVer}`);
  });

  async function loadCalendar() {
    const snap = await getDoc(doc(db, "timetable", "calendar"));
    if (!snap.exists()) return;
    const d = snap.data();
    $("calFirstDay").value = d.firstDay || "2026-09-21";
    $("calLastDay").value = d.lastDay || "2026-12-24";
    $("calEventsJson").value = JSON.stringify(d.events || [], null, 2);
  }
  $("loadCalBtn").addEventListener("click", loadCalendar);
  $("saveCalBtn").addEventListener("click", async () => {
    try {
      const events = JSON.parse($("calEventsJson").value);
      const nextVer = currentVersion + 1;
      const note = $("calChangeNote").value.trim() || "Calendar updated";
      await setDoc(doc(db, "timetable", "calendar"), {
        version: nextVer,
        firstDay: $("calFirstDay").value.trim(),
        lastDay: $("calLastDay").value.trim(),
        events,
        changeNote: note,
        updatedAt: serverTimestamp()
      });
      await setDoc(doc(db, "timetable", "meta"), {
        version: nextVer, changeNote: note, updatedBy: auth.currentUser.email, updatedAt: serverTimestamp()
      });
      await refreshMeta();
      notice(`Published calendar (v${nextVer})`);
    } catch (e) {
      notice(`Invalid JSON: ${e.message}`, true);
    }
  });

  async function loadOffices() {
    const snap = await getDoc(doc(db, "timetable", "teachers"));
    if (snap.exists()) {
      $("officesJson").value = JSON.stringify(snap.data().offices || {}, null, 2);
    }
  }
  $("loadOfficesBtn").addEventListener("click", loadOffices);
  $("saveOfficesBtn").addEventListener("click", async () => {
    try {
      const offices = JSON.parse($("officesJson").value);
      const nextVer = currentVersion + 1;
      await setDoc(doc(db, "timetable", "teachers"), {
        version: nextVer, offices, changeNote: "Teacher offices updated", updatedAt: serverTimestamp()
      });
      await setDoc(doc(db, "timetable", "meta"), {
        version: nextVer, changeNote: "Teacher offices updated", updatedBy: auth.currentUser.email, updatedAt: serverTimestamp()
      });
      await refreshMeta();
      notice(`Published teacher offices (v${nextVer})`);
    } catch (e) {
      notice(`Invalid JSON: ${e.message}`, true);
    }
  });

  async function loadChangelog() {
    const q = query(collection(db, "timetable_changelog"), orderBy("version", "desc"), limit(20));
    const snaps = await getDocs(q);
    const body = $("changelogBody");
    body.innerHTML = "";
    snaps.forEach((s) => {
      const d = s.data();
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>v${d.version}</td><td>${d.scope}</td><td>${d.changeNote}</td><td>${d.updatedBy || ""}</td><td></td>`;
      const btn = document.createElement("button");
      btn.className = "secondary";
      btn.textContent = "Rollback";
      btn.onclick = async () => {
        if (!d.snapshot?.divisionId || !d.snapshot?.rawText) return notice("No snapshot to restore", true);
        const nextVer = currentVersion + 1;
        const note = `Rollback ${d.scope} to v${d.version}`;
        await setDoc(doc(db, "timetable_divisions", String(d.snapshot.divisionId)), {
          id: d.snapshot.divisionId, version: nextVer, rawText: d.snapshot.rawText, changeNote: note, updatedAt: serverTimestamp()
        });
        await setDoc(doc(db, "timetable", "meta"), {
          version: nextVer, changeNote: note, updatedBy: auth.currentUser.email, updatedAt: serverTimestamp()
        });
        await refreshMeta();
        await loadDivision();
        notice(note);
      };
      tr.lastChild.appendChild(btn);
      body.appendChild(tr);
    });
  }
  $("loadChangelogBtn").addEventListener("click", loadChangelog);

  // Announcements
  async function loadAnnouncements() {
    const snaps = await getDocs(query(collection(db, "announcements"), orderBy("createdAt", "desc"), limit(25)));
    const body = $("annListBody");
    body.innerHTML = "";
    snaps.forEach((s) => {
      const d = s.data();
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${d.title}</td><td><span class="badge ${d.priority}">${d.priority}</span></td><td>${d.targetType}${d.targetValue ? ` (${d.targetValue})` : ""}</td><td>${d.showPopup ? "Yes" : "No"}</td><td></td>`;
      const del = document.createElement("button");
      del.className = "danger";
      del.textContent = "Delete";
      del.onclick = async () => { await deleteDoc(doc(db, "announcements", s.id)); await loadAnnouncements(); };
      tr.lastChild.appendChild(del);
      body.appendChild(tr);
    });
  }

  $("publishAnnBtn").addEventListener("click", async () => {
    const startVal = $("annStart").value ? new Date($("annStart").value) : new Date();
    const endVal = $("annEnd").value ? new Date($("annEnd").value) : new Date(Date.now() + 7 * 86400_000);
    await addDoc(collection(db, "announcements"), {
      title: $("annTitle").value.trim(),
      body: $("annBody").value.trim(),
      link: $("annLink").value.trim() || null,
      priority: $("annPriority").value,
      targetType: $("annTargetType").value,
      targetValue: $("annTargetValue").value.trim() || null,
      startAt: Timestamp.fromDate(startVal),
      endAt: Timestamp.fromDate(endVal),
      showPopup: $("annPopup").checked,
      required: $("annRequired").checked,
      createdAt: serverTimestamp(),
      createdBy: auth.currentUser.email
    });
    $("annTitle").value = "";
    $("annBody").value = "";
    await loadAnnouncements();
    notice("Announcement published!");
  });

  // Class Assignments
  async function loadAssignments() {
    const snaps = await getDocs(query(collection(db, "class_assignments"), orderBy("updatedAt", "desc"), limit(30)));
    const body = $("asgListBody");
    body.innerHTML = "";
    snaps.forEach((s) => {
      const d = s.data();
      if (d.deleted) return;
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${d.title}</td><td>${d.subject}</td><td>${d.targetType}${d.targetValue ? ` (${d.targetValue})` : ""}</td><td>${new Date(d.deadlineEpochMs).toLocaleString()}</td><td></td>`;
      const del = document.createElement("button");
      del.className = "danger";
      del.textContent = "Delete";
      del.onclick = async () => {
        await updateDoc(doc(db, "class_assignments", s.id), { deleted: true, updatedAt: serverTimestamp() });
        await loadAssignments();
      };
      tr.lastChild.appendChild(del);
      body.appendChild(tr);
    });
  }

  $("publishAsgBtn").addEventListener("click", async () => {
    const dl = $("asgDeadline").value ? new Date($("asgDeadline").value).getTime() : Date.now() + 3 * 86400_000;
    await addDoc(collection(db, "class_assignments"), {
      title: $("asgTitle").value.trim(),
      subject: $("asgSubject").value.trim().toUpperCase(),
      description: $("asgDesc").value.trim(),
      deadlineEpochMs: dl,
      targetType: $("asgTargetType").value,
      targetValue: $("asgTargetValue").value.trim() || null,
      deleted: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: auth.currentUser.email
    });
    $("asgTitle").value = "";
    $("asgDesc").value = "";
    await loadAssignments();
    notice("Class assignment published!");
  });

  $("importAsgJson").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const arr = JSON.parse(await file.text());
      if (!Array.isArray(arr) || arr.length === 0) throw new Error("Expected a non-empty JSON array.");
      if (!confirm(`Publish ${arr.length} class assignments from ${file.name}?`)) return;
      let count = 0;
      for (const item of arr) {
        if (!item.title || !item.subject || !item.deadlineEpochMs) continue;
        await addDoc(collection(db, "class_assignments"), {
          title: String(item.title).slice(0, 120),
          subject: String(item.subject).toUpperCase().slice(0, 16),
          description: String(item.description || "").slice(0, 2000),
          deadlineEpochMs: Number(item.deadlineEpochMs),
          targetType: item.targetType || "all",
          targetValue: item.targetValue || null,
          deleted: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
          createdBy: auth.currentUser.email
        });
        count++;
      }
      await loadAssignments();
      notice(`Published ${count} class assignments from ${file.name}!`);
    } catch (err) {
      notice(`Assignment import failed: ${err.message}`, true);
    }
    e.target.value = "";
  });

  // Shared Resources Moderation
  async function loadResources() {
    const snaps = await getDocs(query(collection(db, "shared_resources"), orderBy("createdAt", "desc"), limit(50)));
    const body = $("resListBody");
    body.innerHTML = "";
    snaps.forEach((s) => {
      const d = s.data();
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${d.subject}</td><td>${d.type}</td><td><strong>${d.title}</strong><br><span class="muted">${d.content}</span></td><td><span class="badge ${d.status}">${d.status}</span></td><td class="row"></td>`;
      const appBtn = document.createElement("button");
      appBtn.className = "success";
      appBtn.textContent = "Approve";
      appBtn.onclick = async () => { await updateDoc(doc(db, "shared_resources", s.id), { status: "approved" }); await loadResources(); };
      const rejBtn = document.createElement("button");
      rejBtn.className = "danger";
      rejBtn.textContent = "Reject";
      rejBtn.onclick = async () => { await updateDoc(doc(db, "shared_resources", s.id), { status: "rejected" }); await loadResources(); };
      tr.lastChild.append(appBtn, rejBtn);
      body.appendChild(tr);
    });

    const repSnaps = await getDocs(query(collection(db, "resource_reports"), orderBy("createdAt", "desc"), limit(30)));
    const repBody = $("reportsListBody");
    repBody.innerHTML = "";
    repSnaps.forEach((s) => {
      const d = s.data();
      const tr = document.createElement("tr");
      tr.innerHTML = `<td><code>${d.resourceId}</code></td><td>${d.reason || "(no reason)"}</td><td></td>`;
      const del = document.createElement("button");
      del.className = "secondary";
      del.textContent = "Dismiss";
      del.onclick = async () => { await deleteDoc(doc(db, "resource_reports", s.id)); await loadResources(); };
      tr.lastChild.appendChild(del);
      repBody.appendChild(tr);
    });
  }
  $("loadResBtn").addEventListener("click", loadResources);

  // Usage Logs
  let cachedUsage = [];
  function renderUsageLogs() {
    const q = $("usageSearch").value.trim().toLowerCase();
    const filtered = cachedUsage.filter((u) =>
      !q || String(u.rollNo).toLowerCase().includes(q) || String(u.batch).toLowerCase().includes(q)
    );
    const totalOpens = cachedUsage.reduce((acc, u) => acc + (u.openCount || 0), 0);
    $("usageSummary").textContent = `${cachedUsage.length} unique roll number(s) · ${totalOpens} total open(s)`;
    const body = $("usageListBody");
    body.innerHTML = "";
    filtered.forEach((u) => {
      const tr = document.createElement("tr");
      const last = u.lastOpenedAt?.toDate ? u.lastOpenedAt.toDate().toLocaleString() : "-";
      tr.innerHTML = `<td><strong>${u.rollNo}</strong></td><td>${u.batch}</td><td>FY-${u.division}</td><td>${u.openCount}</td><td>${last}</td><td>${u.appVersion || "-"}</td>`;
      body.appendChild(tr);
    });
  }

  async function loadUsageLogs() {
    try {
      const snaps = await getDocs(query(collection(db, "usage_logs"), orderBy("lastOpenedAt", "desc"), limit(500)));
      cachedUsage = snaps.docs.map((s) => s.data());
      renderUsageLogs();
    } catch (e) {
      $("usageSummary").textContent = `Error loading usage logs: ${e.message}`;
    }
  }

  // Optional App Update Request
  async function loadAppUpdate() {
    const snap = await getDoc(doc(db, "timetable", "app_update"));
    if (!snap.exists()) return;
    const d = snap.data();
    $("updCode").value = d.latestVersionCode ?? 6;
    $("updName").value = d.latestVersionName || "";
    $("updUrl").value = d.downloadUrl || "";
    $("updMsg").value = d.message || "";
    $("updEnabled").checked = d.enabled !== false;
  }
  $("loadUpdBtn").addEventListener("click", loadAppUpdate);
  $("saveUpdBtn").addEventListener("click", async () => {
    const code = Number($("updCode").value);
    const name = $("updName").value.trim();
    const url = $("updUrl").value.trim();
    const msg = $("updMsg").value.trim();
    if (!code || !name || !url) return notice("Enter version code, version name, and download link.", true);
    await setDoc(doc(db, "timetable", "app_update"), {
      latestVersionCode: code,
      latestVersionName: name,
      downloadUrl: url,
      message: msg,
      enabled: $("updEnabled").checked,
      updatedAt: serverTimestamp()
    });
    notice(`Published optional update request for v${name} (code ${code}).`);
  });

  $("loadUsageBtn").addEventListener("click", loadUsageLogs);
  $("usageSearch").addEventListener("input", renderUsageLogs);
  $("exportUsageCsvBtn").addEventListener("click", () => {
    const rows = [["RollNo", "Batch", "Division", "Opens", "LastOpened", "AppVersion"]];
    cachedUsage.forEach((u) => {
      const last = u.lastOpenedAt?.toDate ? u.lastOpenedAt.toDate().toISOString() : "";
      rows.push([u.rollNo, u.batch, u.division, u.openCount, last, u.appVersion || ""]);
    });
    const csv = rows.map((r) => r.join(",")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8;" }));
    a.download = "pict_usage_logs.csv";
    a.click();
  });
}
