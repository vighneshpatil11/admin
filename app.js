import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, signInWithEmailAndPassword, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc, collection, getDocs, query, orderBy, limit, serverTimestamp, Timestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { DEFAULT_FIREBASE_CONFIG } from "./firebase-config.js";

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
    if (isAdminUser) await loadResources();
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
    $("divRawText").value = snap.exists() ? (snap.data().rawText || "") : "";
  }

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
}
