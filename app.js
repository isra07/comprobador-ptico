(() => {
  const cfg = window.APP_CONFIG || {};
  if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL.includes("PEGA_AQUI")) {
    document.getElementById("config-warning").classList.remove("hidden");
    return;
  }

  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

  let currentUser = null;
  let currentPerfil = null;
  let empresaConfig = null;
  let qrInterval = null;
  let qrCountdownTimer = null;
  let reminderTimer = null;
  let html5QrScanner = null;
  let selfieStream = null;
  let pendingEvento = null;
  let pendingQrToken = null;
  let pendingPhotoBlob = null;
  let currentGps = null;
  let todayRegsCache = [];
  let lastReportRows = [];
  let lastDetailedRegs = [];
  let lastApprovedIncs = [];
  let lastNameMap = {};
  let selfiesLoadedInTable = false;

  const EVENT_LABELS = {
    ENTRADA_JORNADA: "Entrada Jornada",
    SALIDA_COMIDA: "Salida a Comer",
    REGRESO_COMIDA: "Regreso de Comida",
    SALIDA_JORNADA: "Salida Final"
  };

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));

  const hoyISO = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(new Date());

  const haceDiasISO = (dias) => {
    const d = new Date();
    d.setDate(d.getDate() - dias);
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(d);
  };

  const fmtHoraMX = (iso) => {
    if (!iso) return "";
    return new Intl.DateTimeFormat("es-MX", {
      timeZone: "America/Mexico_City", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
    }).format(new Date(iso));
  };

  const fmtFechaHoraMX = (iso) => new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City", dateStyle: "short", timeStyle: "medium"
  }).format(new Date(iso));

  function getNowMXParts() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Mexico_City", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false
    }).formatToParts(new Date());
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const h = Number(map.hour === "24" ? 0 : map.hour);
    const m = Number(map.minute);
    return { dow: dowMap[map.weekday] ?? new Date().getDay(), mins: h * 60 + m };
  }

  function calcularDistanciaMetros(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const rad = (x) => (x * Math.PI) / 180;
    const dLat = rad(lat2 - lat1);
    const dLon = rad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function playGentleChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      [523.25, 659.25].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.value = 0.08;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + i * 0.16);
        osc.stop(ctx.currentTime + i * 0.16 + 0.14);
      });
    } catch {}
  }

  async function getSignedUrlsMap(paths) {
    const map = {};
    const unique = [...new Set((paths || []).filter(Boolean))];
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const { data } = await sb.storage.from("selfies").createSignedUrls(chunk, 300);
      (data || []).forEach((item) => {
        if (item.signedUrl) map[item.path] = item.signedUrl;
      });
    }
    return map;
  }

  async function descargarSelfie(fotoPath, nombreArchivo) {
    const { data, error } = await sb.storage.from("selfies").download(fotoPath);
    if (error) return alert("No se pudo descargar la foto: " + error.message);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(data);
    a.download = nombreArchivo;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  setInterval(() => {
    const now = new Date();
    const t = new Intl.DateTimeFormat("es-MX", { timeZone: "America/Mexico_City", timeStyle: "medium", hour12: false }).format(now);
    const d = new Intl.DateTimeFormat("es-MX", { timeZone: "America/Mexico_City", dateStyle: "full" }).format(now);
    const el1 = document.getElementById("live-clock-emp");
    const el2 = document.getElementById("live-date-emp");
    const el3 = document.getElementById("sucursal-clock");
    if (el1) el1.textContent = t;
    if (el2) el2.textContent = d;
    if (el3) el3.textContent = t;
  }, 1000);

  // =========================================================
  // INICIO, SESIÓN Y CAMBIO DE PIN
  // =========================================================
  async function init() {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) {
      showLogin();
    } else {
      currentUser = session.user;
      await loadUserWorkspace();
    }
  }

  function showLogin() {
    stopCamerasAndQr();
    if (reminderTimer) { clearInterval(reminderTimer); reminderTimer = null; }
    document.getElementById("app-header").classList.add("hidden");
    document.getElementById("app-content").classList.add("hidden");
    document.getElementById("view-legal").classList.add("hidden");
    document.getElementById("view-login").classList.remove("hidden");
  }

  document.getElementById("form-login").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("login-error");
    errEl.classList.add("hidden");
    const email = document.getElementById("login-email").value.trim();
    const password = document.getElementById("login-password").value;

    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) {
      errEl.textContent = "Correo o contraseña incorrectos.";
      errEl.classList.remove("hidden");
      return;
    }
    currentUser = data.user;
    await loadUserWorkspace();
  });

  document.getElementById("toggle-bootstrap").addEventListener("click", () => {
    document.getElementById("form-bootstrap").classList.toggle("hidden");
  });

  document.getElementById("form-bootstrap").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("boot-error");
    errEl.classList.add("hidden");
    const nombre = document.getElementById("boot-name").value.trim();
    const email = document.getElementById("boot-email").value.trim();
    const password = document.getElementById("boot-pass").value;

    const { data, error } = await sb.auth.signUp({ email, password });
    if (error || !data.user) {
      errEl.textContent = error?.message || "No se pudo crear la cuenta.";
      errEl.classList.remove("hidden");
      return;
    }
    if (!data.session) {
      errEl.textContent = "Revisa en Supabase que 'Confirm email' esté desactivado (Authentication -> Providers -> Email) e intenta ingresar con el botón superior.";
      errEl.classList.remove("hidden");
      return;
    }
    const { error: perfErr } = await sb.from("perfiles").insert({
      id: data.user.id,
      nombre_completo: nombre,
      correo: email,
      rol: "dueno",
      puesto: "Dueño / Dirección"
    });
    if (perfErr) {
      errEl.textContent = "Ya existe un Dueño registrado o hubo un error: " + perfErr.message;
      errEl.classList.remove("hidden");
      return;
    }
    currentUser = data.user;
    await loadUserWorkspace();
  });

  document.getElementById("btn-logout").addEventListener("click", async () => {
    await sb.auth.signOut();
    currentUser = null;
    currentPerfil = null;
    showLogin();
  });

  document.getElementById("btn-change-pin").addEventListener("click", () => {
    document.getElementById("pin-msg").textContent = "";
    document.getElementById("form-change-pin").reset();
    document.getElementById("modal-change-pin").classList.remove("hidden");
  });
  document.getElementById("btn-close-pin").addEventListener("click", () => {
    document.getElementById("modal-change-pin").classList.add("hidden");
  });
  document.getElementById("form-change-pin").addEventListener("submit", async (e) => {
    e.preventDefault();
    const p1 = document.getElementById("pin-new-1").value;
    const p2 = document.getElementById("pin-new-2").value;
    const msg = document.getElementById("pin-msg");
    if (p1 !== p2) {
      msg.textContent = "Los PIN no coinciden.";
      msg.className = "text-xs text-red-600";
      return;
    }
    const { error } = await sb.auth.updateUser({ password: p1 });
    if (error) {
      msg.textContent = "Error: " + error.message;
      msg.className = "text-xs text-red-600";
      return;
    }
    msg.textContent = "✓ PIN actualizado correctamente.";
    msg.className = "text-xs text-emerald-700 font-semibold";
  });

  async function loadUserWorkspace() {
    document.getElementById("view-login").classList.add("hidden");

    const { data: perfil, error: pErr } = await sb
      .from("perfiles")
      .select("*")
      .eq("id", currentUser.id)
      .single();

    if (pErr || !perfil || !perfil.activo) {
      alert("Tu usuario no tiene un perfil activo en Profesionales Ópticos.");
      await sb.auth.signOut();
      showLogin();
      return;
    }
    currentPerfil = perfil;

    const { data: cfgData } = await sb.from("configuracion_empresa").select("*").eq("id", 1).single();
    empresaConfig = cfgData;

    const { data: acept } = await sb
      .from("aceptaciones_legales")
      .select("id")
      .eq("empleado_id", currentUser.id)
      .eq("version_documento", "v1.1-2027")
      .maybeSingle();

    if (!acept) {
      showLegalModal();
      return;
    }

    buildNavigation();
  }

  // =========================================================
  // FIRMA DE ACUERDO LEGAL + AVISO DE PRIVACIDAD
  // =========================================================
  let sigCtx = null;
  let drawing = false;
  let hasSigned = false;

  function showLegalModal() {
    document.getElementById("view-legal").classList.remove("hidden");
    const canvas = document.getElementById("sig-canvas");
    canvas.width = canvas.offsetWidth || 500;
    canvas.height = 144;
    sigCtx = canvas.getContext("2d");
    sigCtx.lineWidth = 2.5;
    sigCtx.lineCap = "round";
    sigCtx.strokeStyle = "#0B1C3D";
    hasSigned = false;

    const getPos = (ev) => {
      const rect = canvas.getBoundingClientRect();
      const touch = ev.touches ? ev.touches[0] : ev;
      return { x: touch.clientX - rect.left, y: touch.clientY - rect.top };
    };

    const start = (ev) => {
      if (ev.touches) ev.preventDefault();
      drawing = true;
      hasSigned = true;
      const p = getPos(ev);
      sigCtx.beginPath();
      sigCtx.moveTo(p.x, p.y);
    };
    const move = (ev) => {
      if (!drawing) return;
      if (ev.touches) ev.preventDefault();
      const p = getPos(ev);
      sigCtx.lineTo(p.x, p.y);
      sigCtx.stroke();
    };
    const end = () => { drawing = false; };

    canvas.onmousedown = start;
    canvas.onmousemove = move;
    window.onmouseup = end;
    canvas.ontouchstart = start;
    canvas.ontouchmove = move;
    canvas.ontouchend = end;
  }

  document.getElementById("btn-clear-sig").addEventListener("click", () => {
    const canvas = document.getElementById("sig-canvas");
    sigCtx.clearRect(0, 0, canvas.width, canvas.height);
    hasSigned = false;
  });

  document.getElementById("btn-save-legal").addEventListener("click", async () => {
    const errEl = document.getElementById("legal-error");
    errEl.classList.add("hidden");
    if (!document.getElementById("chk-acuerdo").checked || !document.getElementById("chk-privacidad").checked) {
      errEl.textContent = "Debes marcar ambas casillas para continuar.";
      errEl.classList.remove("hidden");
      return;
    }
    if (!hasSigned) {
      errEl.textContent = "Por favor dibuja tu firma en el recuadro.";
      errEl.classList.remove("hidden");
      return;
    }
    const firmaBase64 = document.getElementById("sig-canvas").toDataURL("image/png");
    const { error } = await sb.from("aceptaciones_legales").insert({
      empleado_id: currentUser.id,
      version_documento: "v1.1-2027",
      acepto_acuerdo_checador: true,
      acepto_aviso_privacidad: true,
      firma_base64: firmaBase64,
      user_agent: navigator.userAgent.slice(0, 200)
    });
    if (error) {
      errEl.textContent = "Error al guardar: " + error.message;
      errEl.classList.remove("hidden");
      return;
    }
    document.getElementById("view-legal").classList.add("hidden");
    buildNavigation();
  });

  // =========================================================
  // RECORDATORIOS Y NOTIFICACIONES DE ENTRADA/SALIDA
  // =========================================================
  function timeStrToMinutes(tStr) {
    if (!tStr) return null;
    const [h, m] = tStr.split(":").map(Number);
    return h * 60 + m;
  }

  function evaluateReminders() {
    if (!empresaConfig) return;
    const { dow, mins } = getNowMXParts();
    const banner = document.getElementById("reminder-banner");
    const textEl = document.getElementById("reminder-text");
    if (!banner || dow === 0) {
      if (banner) banner.classList.add("hidden");
      return;
    }

    const iniStr = (dow === 6 ? empresaConfig.horario_sab_inicio : empresaConfig.horario_lv_inicio).slice(0, 5);
    const finStr = (dow === 6 ? empresaConfig.horario_sab_fin : empresaConfig.horario_lv_fin).slice(0, 5);
    const ini = timeStrToMinutes(iniStr);
    const fin = timeStrToMinutes(finStr);

    const hasEnt = todayRegsCache.some((r) => r.tipo_evento === "ENTRADA_JORNADA");
    const hasSal = todayRegsCache.some((r) => r.tipo_evento === "SALIDA_JORNADA");

    let msg = null;
    let key = null;

    if (!hasEnt && mins >= ini - 15 && mins <= ini + 30) {
      msg = `⏰ Es hora de tu Entrada (${iniStr}). Recuerda registrar tu asistencia.`;
      key = `${hoyISO()}_ENT`;
    } else if (hasEnt && !hasSal && mins >= fin - 15 && mins <= fin + 60) {
      msg = `⏰ Se acerca o es tu hora de Salida (${finStr}). No olvides registrar tu salida final.`;
      key = `${hoyISO()}_SAL`;
    }

    if (msg) {
      textEl.textContent = msg;
      banner.classList.remove("hidden");
      if (key && !sessionStorage.getItem(key)) {
        sessionStorage.setItem(key, "1");
        playGentleChime();
        if ("Notification" in window && Notification.permission === "granted") {
          new Notification("Profesionales Ópticos — Checador", { body: msg });
        }
      }
    } else {
      banner.classList.add("hidden");
    }
  }

  document.getElementById("btn-enable-notif").addEventListener("click", async () => {
    const st = document.getElementById("notif-status");
    if (!("Notification" in window)) {
      st.textContent = "Este navegador no soporta notificaciones web (usa las Alarmas de Celular).";
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === "granted") {
      st.textContent = "✓ Avisos activados mientras la app esté abierta.";
      new Notification("Profesionales Ópticos", { body: "Avisos de entrada y salida activados ✓" });
    } else {
      st.textContent = "Permiso denegado. Usa el botón de Alarmas L-S en tu celular.";
    }
  });

  document.getElementById("btn-download-ics").addEventListener("click", () => {
    const lvIni = (empresaConfig?.horario_lv_inicio || "09:30").slice(0, 5).replace(":", "") + "00";
    const lvFin = (empresaConfig?.horario_lv_fin || "18:30").slice(0, 5).replace(":", "") + "00";
    const sabIni = (empresaConfig?.horario_sab_inicio || "10:00").slice(0, 5).replace(":", "") + "00";
    const sabFin = (empresaConfig?.horario_sab_fin || "14:00").slice(0, 5).replace(":", "") + "00";

    const nextDateForDow = (targetDow) => {
      const d = new Date();
      const diff = (targetDow - d.getDay() + 7) % 7;
      d.setDate(d.getDate() + diff);
      return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(d).replace(/-/g, "");
    };
    const nextMon = nextDateForDow(1);
    const nextSat = nextDateForDow(6);

    const makeEvent = (uid, summary, dtDate, hhmmss, rrule) => [
      "BEGIN:VEVENT",
      `UID:${uid}@profesionalesopticos.mx`,
      `SUMMARY:${summary}`,
      "DESCRIPTION:Recuerda checar tu asistencia en Checador Profesionales Opticos.",
      `DTSTART;TZID=America/Mexico_City:${dtDate}T${hhmmss}`,
      "DURATION:PT5M",
      `RRULE:${rrule}`,
      "BEGIN:VALARM",
      "TRIGGER:-PT5M",
      "ACTION:DISPLAY",
      `DESCRIPTION:${summary} en 5 minutos`,
      "END:VALARM",
      "END:VEVENT"
    ].join("\r\n");

    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Profesionales Opticos//Checador LFT 2027//ES",
      makeEvent("ent-lv", "Checar Entrada — Profesionales Opticos", nextMon, lvIni, "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"),
      makeEvent("sal-lv", "Checar Salida — Profesionales Opticos", nextMon, lvFin, "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"),
      makeEvent("ent-sab", "Checar Entrada Sabado — Profesionales Opticos", nextSat, sabIni, "FREQ=WEEKLY;BYDAY=SA"),
      makeEvent("sal-sab", "Checar Salida Sabado — Profesionales Opticos", nextSat, sabFin, "FREQ=WEEKLY;BYDAY=SA"),
      "END:VCALENDAR"
    ].join("\r\n");

    const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "Alarmas_Checador_Profesionales_Opticos.ics";
    a.click();
    document.getElementById("notif-status").textContent = "✓ Archivo descargado: ábrelo para guardar las 4 alarmas semanales en tu celular.";
  });

  // =========================================================
  // NAVEGACIÓN POR ROLES
  // =========================================================
  function buildNavigation() {
    document.getElementById("app-header").classList.remove("hidden");
    document.getElementById("app-content").classList.remove("hidden");
    const rolLabel = { dueno: "Dueño", encargado: "Encargado", empleado: "Empleado" }[currentPerfil.rol];
    document.getElementById("header-user-info").textContent = `${currentPerfil.nombre_completo} (${rolLabel})`;

    const tabs = [
      { id: "tab-checar", label: "Checar" },
      { id: "tab-historial", label: "Historial" }
    ];
    if (["dueno", "encargado"].includes(currentPerfil.rol)) {
      tabs.push({ id: "tab-pantalla-qr", label: "Pantalla QR" });
      tabs.push({ id: "tab-reportes", label: "Reportes LFT" });
      tabs.push({ id: "tab-incidencias", label: "Incidencias" });
    }
    if (currentPerfil.rol === "dueno") {
      tabs.push({ id: "tab-empleados", label: "Empleados" });
      tabs.push({ id: "tab-config", label: "Configuración" });
    }

    const nav = document.getElementById("nav-buttons");
    nav.innerHTML = "";
    tabs.forEach((t, idx) => {
      const btn = document.createElement("button");
      btn.textContent = t.label;
      btn.dataset.tab = t.id;
      btn.className = "nav-tab px-3 py-1.5 rounded-lg font-medium transition " +
        (idx === 0 ? "bg-white text-[#0B1C3D]" : "text-slate-200 hover:bg-white/10");
      btn.onclick = () => switchTab(t.id);
      nav.appendChild(btn);
    });

    if (reminderTimer) clearInterval(reminderTimer);
    reminderTimer = setInterval(evaluateReminders, 30000);
    switchTab("tab-checar");
  }

  function stopCamerasAndQr() {
    if (qrInterval) { clearInterval(qrInterval); qrInterval = null; }
    if (qrCountdownTimer) { clearInterval(qrCountdownTimer); qrCountdownTimer = null; }
    if (html5QrScanner) {
      html5QrScanner.stop().then(() => html5QrScanner.clear()).catch(() => {});
      html5QrScanner = null;
    }
    if (selfieStream) {
      selfieStream.getTracks().forEach((tr) => tr.stop());
      selfieStream = null;
    }
  }

  function switchTab(tabId) {
    stopCamerasAndQr();
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    document.getElementById(tabId).classList.remove("hidden");
    document.querySelectorAll(".nav-tab").forEach((b) => {
      if (b.dataset.tab === tabId) {
        b.className = "nav-tab px-3 py-1.5 rounded-lg font-medium bg-white text-[#0B1C3D]";
      } else {
        b.className = "nav-tab px-3 py-1.5 rounded-lg font-medium text-slate-200 hover:bg-white/10";
      }
    });

    if (tabId === "tab-checar") loadEmpleadoPanel();
    if (tabId === "tab-historial") initHistorialTab();
    if (tabId === "tab-pantalla-qr") startQrScreen();
    if (tabId === "tab-reportes") initReportesPanel();
    if (tabId === "tab-incidencias") loadAdminIncidencias();
    if (tabId === "tab-empleados") loadEmpleadosPanel();
    if (tabId === "tab-config") loadConfigPanel();
  }

  // =========================================================
  // FLUJO DE CHECADA: FOTO + GPS (<= 200M) O FOTO + QR DESPUÉS
  // =========================================================
  function resetChecarUI() {
    stopCamerasAndQr();
    document.getElementById("checar-step-select").classList.remove("hidden");
    document.getElementById("checar-step-selfie").classList.add("hidden");
    document.getElementById("checar-step-qr").classList.add("hidden");
    document.getElementById("qr-error").classList.add("hidden");
    document.getElementById("checar-status").textContent = "";
    document.getElementById("fallback-photo-ready").classList.add("hidden");
    document.getElementById("selfie-file-input").value = "";
    pendingEvento = null;
    pendingQrToken = null;
    pendingPhotoBlob = null;
    currentGps = null;
  }

  document.querySelectorAll(".btn-evento").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ev = btn.dataset.evento;
      if (todayRegsCache.some((r) => r.tipo_evento === ev)) {
        if (!confirm(`Ya registraste "${EVENT_LABELS[ev]}" hoy. ¿Seguro que quieres hacer otro registro de este tipo?`)) return;
      }
      startSelfieAndGpsStep(ev);
    });
  });
  document.getElementById("btn-cancel-checar-1").addEventListener("click", resetChecarUI);
  document.getElementById("btn-cancel-checar-2").addEventListener("click", resetChecarUI);
  document.getElementById("btn-refresh-gps").addEventListener("click", refreshGpsBanner);

  async function refreshGpsBanner() {
    const banner = document.getElementById("gps-status-banner");
    banner.className = "p-2.5 rounded-xl text-xs font-medium bg-slate-100 text-slate-700";
    banner.textContent = "📡 Obteniendo ubicación GPS...";

    if (!navigator.geolocation) {
      banner.className = "p-2.5 rounded-xl text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200";
      banner.textContent = "⚠️ Este dispositivo no soporta GPS. Usa el botón de escanear QR después de tomar tu foto.";
      return null;
    }

    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const latSuc = Number(empresaConfig?.latitud_sucursal ?? 18.9210309);
          const lngSuc = Number(empresaConfig?.longitud_sucursal ?? -99.2262392);
          const radioMax = Number(empresaConfig?.radio_max_metros ?? 200);
          const dist = Math.round(calcularDistanciaMetros(pos.coords.latitude, pos.coords.longitude, latSuc, lngSuc));
          currentGps = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: Math.round(pos.coords.accuracy || 0),
            distancia: dist
          };

          if (dist <= radioMax) {
            banner.className = "p-2.5 rounded-xl text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200";
            banner.textContent = `📍 Ubicación validada: estás a ${dist} m de Profesionales Ópticos (máx. ${radioMax} m) ✓`;
          } else {
            banner.className = "p-2.5 rounded-xl text-xs font-semibold bg-rose-50 text-rose-800 border border-rose-200";
            banner.textContent = `⚠️ Estás a ${dist} m de la óptica (máximo permitido: ${radioMax} m). Acércate o usa el QR de sucursal.`;
          }
          resolve(currentGps);
        },
        () => {
          currentGps = null;
          banner.className = "p-2.5 rounded-xl text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200";
          banner.textContent = "⚠️ No se pudo leer el GPS (permiso denegado o señal débil). Activa Ubicación o escanea el QR.";
          resolve(null);
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
      );
    });
  }

  async function startSelfieAndGpsStep(evento) {
    pendingEvento = evento;
    pendingPhotoBlob = null;
    pendingQrToken = null;
    document.getElementById("checar-receipt").classList.add("hidden");
    document.getElementById("checar-step-select").classList.add("hidden");
    document.getElementById("checar-step-qr").classList.add("hidden");
    document.getElementById("checar-step-selfie").classList.remove("hidden");
    document.getElementById("selfie-fallback-box").classList.add("hidden");
    document.getElementById("lbl-evento-selfie").textContent = EVENT_LABELS[evento];
    document.getElementById("checar-status").textContent = "";

    refreshGpsBanner();

    const video = document.getElementById("selfie-video");
    try {
      selfieStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 640 } },
        audio: false
      });
      video.srcObject = selfieStream;
      await video.play();
    } catch (e) {
      document.getElementById("selfie-fallback-box").classList.remove("hidden");
    }
  }

  async function compressImageToJpegBlob(sourceEl, isVideo) {
    const canvas = document.createElement("canvas");
    const maxDim = 480;
    const w = isVideo ? (sourceEl.videoWidth || 480) : sourceEl.naturalWidth;
    const h = isVideo ? (sourceEl.videoHeight || 480) : sourceEl.naturalHeight;
    const scale = Math.min(1, maxDim / Math.max(w, h));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(sourceEl, 0, 0, canvas.width, canvas.height);
    return new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.65));
  }

  async function captureCurrentPhotoBlob() {
    if (pendingPhotoBlob) return pendingPhotoBlob;
    const video = document.getElementById("selfie-video");
    if (!selfieStream) {
      document.getElementById("selfie-fallback-box").classList.remove("hidden");
      return null;
    }
    pendingPhotoBlob = await compressImageToJpegBlob(video, true);
    return pendingPhotoBlob;
  }

  document.getElementById("selfie-file-input").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const img = new Image();
    img.onload = async () => {
      pendingPhotoBlob = await compressImageToJpegBlob(img, false);
      document.getElementById("fallback-photo-ready").classList.remove("hidden");
    };
    img.src = URL.createObjectURL(file);
  });

  document.getElementById("btn-take-selfie-gps").addEventListener("click", async () => {
    const status = document.getElementById("checar-status");
    const blob = await captureCurrentPhotoBlob();
    if (!blob) {
      status.textContent = "Toma primero tu fotografía usando el selector de archivo arriba.";
      return;
    }
    status.textContent = "Validando GPS y registrando en el servidor...";
    if (!currentGps) await refreshGpsBanner();
    await submitChecadaWithBlob(blob, null);
  });

  document.getElementById("btn-take-selfie-then-qr").addEventListener("click", async () => {
    const status = document.getElementById("checar-status");
    const blob = await captureCurrentPhotoBlob();
    if (!blob) {
      status.textContent = "Toma primero tu fotografía usando el selector de archivo arriba.";
      return;
    }
    if (selfieStream) {
      selfieStream.getTracks().forEach((tr) => tr.stop());
      selfieStream = null;
    }
    setTimeout(startQrScanAfterPhoto, 300);
  });

  async function startQrScanAfterPhoto() {
    document.getElementById("checar-step-selfie").classList.add("hidden");
    document.getElementById("checar-step-qr").classList.remove("hidden");
    const qrErr = document.getElementById("qr-error");
    qrErr.classList.add("hidden");

    try {
      html5QrScanner = new Html5Qrcode("qr-reader");
      await html5QrScanner.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        async (decodedText) => {
          pendingQrToken = decodedText.trim();
          try { await html5QrScanner.stop(); html5QrScanner.clear(); } catch {}
          html5QrScanner = null;
          await submitChecadaWithBlob(pendingPhotoBlob, pendingQrToken);
        }
      );
    } catch (e) {
      qrErr.textContent = "No se pudo abrir la cámara trasera. Revisa los permisos de cámara.";
      qrErr.classList.remove("hidden");
    }
  }

  async function submitChecadaWithBlob(blob, qrToken) {
    const status = document.getElementById("checar-status");
    const qrErr = document.getElementById("qr-error");
    try {
      const filePath = `${currentUser.id}/${hoyISO()}_${Date.now()}.jpg`;
      const { error: upErr } = await sb.storage.from("selfies").upload(filePath, blob, {
        contentType: "image/jpeg", upsert: false
      });
      if (upErr) throw upErr;

      const { data, error: rpcErr } = await sb.rpc("registrar_checada", {
        p_token_qr: qrToken || null,
        p_tipo_evento: pendingEvento,
        p_foto_path: filePath,
        p_dispositivo_info: navigator.userAgent.slice(0, 120),
        p_latitud: currentGps?.lat ?? null,
        p_longitud: currentGps?.lng ?? null,
        p_precision_gps_m: currentGps?.accuracy ?? null
      });
      if (rpcErr) throw rpcErr;

      resetChecarUI();
      const rec = document.getElementById("checar-receipt");
      rec.innerHTML = `
        <div class="font-bold">✓ Registro guardado correctamente</div>
        <div>Evento: <strong>${esc(EVENT_LABELS[data.tipo_evento])}</strong></div>
        <div>Hora oficial del servidor: <strong>${fmtFechaHoraMX(data.fecha_hora_servidor)}</strong></div>
        <div>Validación: <strong>${esc(data.metodo_validacion)}</strong> ${data.distancia_metros !== null ? `(${data.distancia_metros} m)` : ""}</div>
        <div class="text-xs text-emerald-700 break-all">Hash integridad: ${esc(data.hash_integridad)}</div>
      `;
      rec.classList.remove("hidden");
      loadEmpleadoPanel();
    } catch (err) {
      const msg = "Error: " + (err.message || err);
      status.textContent = msg;
      qrErr.textContent = msg;
      qrErr.classList.remove("hidden");
    }
  }

  async function loadEmpleadoPanel() {
    document.getElementById("emp-inc-fecha").value = hoyISO();
    const { data: regs } = await sb
      .from("registros_asistencia")
      .select("*")
      .eq("empleado_id", currentUser.id)
      .order("fecha_hora_servidor", { ascending: false })
      .limit(15);

    const hoy = hoyISO();
    todayRegsCache = (regs || []).filter((r) => r.fecha_local === hoy);

    const hasEnt = todayRegsCache.some((r) => r.tipo_evento === "ENTRADA_JORNADA");
    const hasSCom = todayRegsCache.some((r) => r.tipo_evento === "SALIDA_COMIDA");
    const hasRCom = todayRegsCache.some((r) => r.tipo_evento === "REGRESO_COMIDA");
    const hasSal = todayRegsCache.some((r) => r.tipo_evento === "SALIDA_JORNADA");
    const { dow } = getNowMXParts();

    let sugerido = null;
    if (!hasEnt) sugerido = "ENTRADA_JORNADA";
    else if (dow !== 6 && !hasSCom && !hasSal) sugerido = "SALIDA_COMIDA";
    else if (hasSCom && !hasRCom && !hasSal) sugerido = "REGRESO_COMIDA";
    else if (!hasSal) sugerido = "SALIDA_JORNADA";

    const statusBox = document.getElementById("emp-today-status");
    const resumenHoy = todayRegsCache.length
      ? todayRegsCache.slice().reverse().map((r) => `${EVENT_LABELS[r.tipo_evento]} (${fmtHoraMX(r.fecha_hora_servidor).slice(0, 5)})`).join(" · ")
      : "Aún no tienes registros hoy.";
    statusBox.innerHTML = `<strong>Hoy (${hoy}):</strong> ${esc(resumenHoy)} ${sugerido ? `<span class="block mt-1 text-[#0B1C3D] font-semibold">👉 Siguiente paso sugerido: ${EVENT_LABELS[sugerido]}</span>` : `<span class="block mt-1 text-emerald-700 font-semibold">✓ Jornada de hoy completada</span>`}`;

    document.querySelectorAll(".btn-evento").forEach((b) => {
      const oldBadge = b.querySelector(".sug-badge");
      if (oldBadge) oldBadge.remove();
      b.classList.remove("ring-4", "ring-[#0B1C3D]");
      if (b.dataset.evento === sugerido) {
        b.classList.add("ring-4", "ring-[#0B1C3D]");
        const sp = document.createElement("span");
        sp.className = "sug-badge absolute -top-2 right-2 bg-[#0B1C3D] text-white text-[10px] px-2 py-0.5 rounded-full shadow";
        sp.textContent = "Siguiente";
        b.appendChild(sp);
      }
    });

    evaluateReminders();

    const list = document.getElementById("emp-recent-list");
    if (!regs || !regs.length) {
      list.innerHTML = `<p class="text-slate-400">Aún no tienes checadas registradas.</p>`;
    } else {
      list.innerHTML = regs.map((r) => `
        <div class="flex justify-between items-center border-b pb-2">
          <div>
            <span class="font-semibold">${esc(EVENT_LABELS[r.tipo_evento])}</span>
            <span class="text-xs text-slate-500 block">${r.fecha_local} · ${esc(r.metodo_validacion || "FOTO_QR")}${r.distancia_metros !== null ? ` (${r.distancia_metros} m)` : ""}</span>
          </div>
          <span class="font-mono font-bold text-[#0B1C3D]">${fmtHoraMX(r.fecha_hora_servidor)}</span>
        </div>
      `).join("");
    }

    const { data: incs } = await sb
      .from("incidencias_ajustes")
      .select("*")
      .eq("empleado_id", currentUser.id)
      .order("creado_en", { ascending: false })
      .limit(10);

    const incList = document.getElementById("emp-inc-list");
    incList.innerHTML = (incs || []).map((i) => `
      <div class="flex justify-between items-center bg-slate-50 p-2 rounded-lg">
        <div>
          <strong>${esc(i.tipo)}</strong> (${i.fecha_afectada}) — ${esc(i.motivo)}
        </div>
        <span class="px-2 py-0.5 rounded text-xs font-bold ${
          i.estatus === "APROBADA" ? "bg-emerald-100 text-emerald-800" :
          i.estatus === "RECHAZADA" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-800"
        }">${i.estatus}</span>
      </div>
    `).join("") || `<p class="text-slate-400">Sin solicitudes.</p>`;
  }

  document.getElementById("form-emp-incidencia").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("emp-inc-msg");
    const { error } = await sb.rpc("crear_incidencia", {
      p_empleado_id: currentUser.id,
      p_fecha: document.getElementById("emp-inc-fecha").value,
      p_tipo: document.getElementById("emp-inc-tipo").value,
      p_hora: document.getElementById("emp-inc-hora").value || null,
      p_evento: document.getElementById("emp-inc-evento").value || null,
      p_motivo: document.getElementById("emp-inc-motivo").value.trim()
    });
    if (error) { msg.textContent = "Error: " + error.message; return; }
    msg.textContent = "Solicitud enviada ✓";
    e.target.reset();
    loadEmpleadoPanel();
  });

  // =========================================================
  // HISTORIAL VISIBLE + TABLERO EN VIVO DE HOY
  // =========================================================
  async function initHistorialTab() {
    if (!document.getElementById("hist-desde").value) {
      document.getElementById("hist-desde").value = haceDiasISO(7);
      document.getElementById("hist-hasta").value = hoyISO();
    }
    const isAdmin = ["dueno", "encargado"].includes(currentPerfil.rol);
    const wrap = document.getElementById("hist-emp-wrap");
    const liveCard = document.getElementById("today-live-card");

    if (isAdmin) {
      wrap.classList.remove("hidden");
      liveCard.classList.remove("hidden");
      const hoy = hoyISO();
      document.getElementById("today-live-date").textContent = hoy;

      const [{ data: emps }, { data: todayAll }] = await Promise.all([
        sb.from("perfiles").select("id, nombre_completo, puesto, activo").eq("activo", true).order("nombre_completo"),
        sb.from("registros_asistencia").select("*").eq("fecha_local", hoy).order("fecha_hora_servidor")
      ]);

      document.getElementById("hist-emp").innerHTML = `<option value="ALL">Todos</option>` +
        (emps || []).map((e) => `<option value="${e.id}">${esc(e.nombre_completo)}</option>`).join("");

      const board = document.getElementById("today-live-board");
      board.innerHTML = (emps || []).map((emp) => {
        const my = (todayAll || []).filter((r) => r.empleado_id === emp.id);
        const ent = my.find((r) => r.tipo_evento === "ENTRADA_JORNADA");
        const sCom = my.filter((r) => r.tipo_evento === "SALIDA_COMIDA").pop();
        const rCom = my.filter((r) => r.tipo_evento === "REGRESO_COMIDA").pop();
        const sal = my.filter((r) => r.tipo_evento === "SALIDA_JORNADA").pop();

        let badge = `<span class="bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full font-semibold">Sin entrada</span>`;
        if (sal) badge = `<span class="bg-sky-100 text-sky-800 px-2 py-0.5 rounded-full font-semibold">Salió ${fmtHoraMX(sal.fecha_hora_servidor).slice(0, 5)}</span>`;
        else if (sCom && !rCom) badge = `<span class="bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full font-semibold">En comida (${fmtHoraMX(sCom.fecha_hora_servidor).slice(0, 5)})</span>`;
        else if (ent) badge = `<span class="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full font-semibold">En turno (${fmtHoraMX(ent.fecha_hora_servidor).slice(0, 5)})</span>`;

        return `
          <div class="border rounded-xl p-2.5 flex justify-between items-center gap-2 bg-slate-50">
            <div class="min-w-0">
              <div class="font-bold text-[#0B1C3D] truncate">${esc(emp.nombre_completo)}</div>
              <div class="text-[11px] text-slate-500">${esc(emp.puesto || "")}</div>
            </div>
            <div class="shrink-0">${badge}</div>
          </div>
        `;
      }).join("");
    } else {
      wrap.classList.add("hidden");
      liveCard.classList.add("hidden");
    }
    await buscarHistorial();
  }

  document.getElementById("btn-hist-buscar").addEventListener("click", buscarHistorial);

  async function buscarHistorial() {
    const lista = document.getElementById("hist-lista");
    lista.innerHTML = `<p class="text-sm text-slate-500 col-span-full">Cargando historial y fotografías...</p>`;

    const desde = document.getElementById("hist-desde").value;
    const hasta = document.getElementById("hist-hasta").value;
    const isAdmin = ["dueno", "encargado"].includes(currentPerfil.rol);

    let q = sb.from("registros_asistencia").select("*")
      .gte("fecha_local", desde).lte("fecha_local", hasta)
      .order("fecha_hora_servidor", { ascending: false });

    if (!isAdmin) {
      q = q.eq("empleado_id", currentUser.id);
    } else {
      const selEmp = document.getElementById("hist-emp").value;
      if (selEmp !== "ALL") q = q.eq("empleado_id", selEmp);
    }

    const [{ data: regs, error }, { data: perfiles }] = await Promise.all([
      q,
      isAdmin ? sb.from("perfiles").select("id, nombre_completo") : Promise.resolve({ data: [currentPerfil] })
    ]);

    if (error) {
      lista.innerHTML = `<p class="text-sm text-red-600 col-span-full">Error: ${esc(error.message)}</p>`;
      return;
    }

    if (!regs || !regs.length) {
      lista.innerHTML = `<p class="text-sm text-slate-400 col-span-full bg-white p-6 rounded-2xl border text-center">No hay registros en este rango de fechas.</p>`;
      return;
    }

    const nameMap = Object.fromEntries((perfiles || []).map((p) => [p.id, p.nombre_completo]));
    const urlMap = await getSignedUrlsMap(regs.map((r) => r.foto_path));

    lista.innerHTML = regs.map((r) => {
      const nombre = nameMap[r.empleado_id] || "Usuario";
      const hora = fmtHoraMX(r.fecha_hora_servidor);
      const url = urlMap[r.foto_path];
      return `
        <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-4 flex gap-3 items-start">
          ${url
            ? `<img src="${url}" alt="Selfie" class="w-24 h-24 object-cover rounded-xl border shrink-0 bg-slate-100" />`
            : `<div class="w-24 h-24 rounded-xl bg-slate-100 border flex items-center justify-center text-[10px] text-slate-400 shrink-0">Sin foto</div>`}
          <div class="text-xs space-y-1 min-w-0 flex-1">
            <div class="font-bold text-sm text-[#0B1C3D] truncate">${esc(nombre)}</div>
            <div class="font-semibold text-slate-700">${esc(EVENT_LABELS[r.tipo_evento] || r.tipo_evento)}</div>
            <div class="font-mono text-slate-600">${r.fecha_local} · <strong>${hora}</strong></div>
            <div class="text-slate-500">${esc(r.metodo_validacion || "FOTO_QR")}${r.distancia_metros !== null ? ` (${r.distancia_metros} m)` : ""}</div>
            ${r.foto_path ? `
              <button data-path="${esc(r.foto_path)}" data-fname="${esc(`${nombre.replace(/\s+/g, "_")}_${r.fecha_local}_${hora.replace(/:/g, "-")}.jpg`)}"
                class="btn-dl-selfie mt-1 inline-block text-[11px] bg-slate-100 hover:bg-slate-200 text-[#0B1C3D] border border-slate-300 px-2.5 py-1 rounded-lg font-medium">
                Descargar foto
              </button>` : ""}
          </div>
        </div>
      `;
    }).join("");

    lista.querySelectorAll(".btn-dl-selfie").forEach((b) => {
      b.onclick = () => descargarSelfie(b.dataset.path, b.dataset.fname);
    });
  }

  // =========================================================
  // PANTALLA DE QR DINÁMICO (SUCURSAL)
  // =========================================================
  async function startQrScreen() {
    const qrBox = document.getElementById("qr-display");
    const errEl = document.getElementById("qr-screen-error");
    let secondsLeft = 25;

    async function refreshQr() {
      errEl.classList.add("hidden");
      const { data, error } = await sb.rpc("generar_qr_sucursal");
      if (error) {
        errEl.textContent = "Error al generar QR: " + error.message;
        errEl.classList.remove("hidden");
        return;
      }
      qrBox.innerHTML = "";
      new QRCode(qrBox, {
        text: data.token,
        width: 240,
        height: 240,
        colorDark: "#0B1C3D",
        colorLight: "#ffffff"
      });
      secondsLeft = 25;
    }

    await refreshQr();
    qrInterval = setInterval(refreshQr, 25000);
    qrCountdownTimer = setInterval(() => {
      secondsLeft = Math.max(0, secondsLeft - 1);
      document.getElementById("qr-countdown").textContent = secondsLeft;
      document.getElementById("qr-progress").style.width = `${(secondsLeft / 25) * 100}%`;
    }, 1000);
  }

  // =========================================================
  // REPORTES LFT 2027, HISTORIAL DETALLADO Y EXPORTACIÓN
  // =========================================================
  async function initReportesPanel() {
    const today = hoyISO();
    if (!document.getElementById("rep-desde").value) {
      const d = new Date();
      const day = d.getDay();
      const diffMon = day === 0 ? -6 : 1 - day;
      d.setDate(d.getDate() + diffMon);
      document.getElementById("rep-desde").value = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(d);
      document.getElementById("rep-hasta").value = today;
    }
    document.getElementById("lbl-max-horas").textContent = empresaConfig?.jornada_semanal_max_horas ?? 46;

    const { data: emps } = await sb.from("perfiles").select("id, nombre_completo").order("nombre_completo");
    const sel = document.getElementById("rep-empleado");
    sel.innerHTML = `<option value="ALL">Todos los empleados</option>` +
      (emps || []).map((e) => `<option value="${e.id}">${esc(e.nombre_completo)}</option>`).join("");

    await generarReporte();
  }

  document.getElementById("btn-generar-reporte").addEventListener("click", generarReporte);

  function getWeekMonday(dateStr) {
    const d = new Date(dateStr + "T12:00:00");
    const day = d.getDay();
    const diff = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + diff);
    return d.toISOString().slice(0, 10);
  }

  async function generarReporte() {
    selfiesLoadedInTable = false;
    const desde = document.getElementById("rep-desde").value;
    const hasta = document.getElementById("rep-hasta").value;
    const empFilter = document.getElementById("rep-empleado").value;
    document.getElementById("rep-print-status").classList.add("hidden");

    document.getElementById("print-meta").textContent =
      `Periodo: ${desde} al ${hasta} | Generado el: ${fmtFechaHoraMX(new Date().toISOString())}`;

    let qRegs = sb.from("registros_asistencia").select("*").gte("fecha_local", desde).lte("fecha_local", hasta).order("fecha_hora_servidor");
    let qIncs = sb.from("incidencias_ajustes").select("*").gte("fecha_afectada", desde).lte("fecha_afectada", hasta).eq("estatus", "APROBADA");
    if (empFilter !== "ALL") {
      qRegs = qRegs.eq("empleado_id", empFilter);
      qIncs = qIncs.eq("empleado_id", empFilter);
    }

    const [{ data: perfiles }, { data: regs }, { data: incs }] = await Promise.all([
      sb.from("perfiles").select("id, nombre_completo"),
      qRegs,
      qIncs
    ]);

    const nameMap = Object.fromEntries((perfiles || []).map((p) => [p.id, p.nombre_completo]));
    lastNameMap = nameMap;
    lastDetailedRegs = regs || [];
    lastApprovedIncs = incs || [];

    const grouped = {};
    const ensureDay = (empId, fecha) => {
      const k = `${empId}|${fecha}`;
      if (!grouped[k]) {
        grouped[k] = {
          empId, nombre: nameMap[empId] || "Usuario", fecha,
          eventos: {}, origRegs: [], notas: []
        };
      }
      return grouped[k];
    };

    lastDetailedRegs.forEach((r) => {
      const g = ensureDay(r.empleado_id, r.fecha_local);
      g.origRegs.push(r);
      const hm = fmtHoraMX(r.fecha_hora_servidor).slice(0, 5);
      if (!g.eventos[r.tipo_evento]) g.eventos[r.tipo_evento] = { hora: hm, fuente: "Original" };
    });

    lastApprovedIncs.forEach((i) => {
      const g = ensureDay(i.empleado_id, i.fecha_afectada);
      if (i.tipo === "CORRECCION_OLVIDO" && i.evento_corregido && i.hora_manual) {
        g.eventos[i.evento_corregido] = { hora: i.hora_manual.slice(0, 5), fuente: "Corrección" };
      }
      g.notas.push(`${i.tipo}: ${i.motivo}`);
    });

    const rows = Object.values(grouped).sort((a, b) => a.fecha.localeCompare(b.fecha) || a.nombre.localeCompare(b.nombre));
    const maxSemanal = Number(empresaConfig?.jornada_semanal_max_horas ?? 46);
    const comidaCuenta = empresaConfig?.comida_cuenta_en_jornada ?? true;
    const tol = Number(empresaConfig?.tolerancia_retardo_min ?? 10);

    const semanal = {};
    lastReportRows = [];

    const diarioBody = document.getElementById("rep-diario-body");
    diarioBody.innerHTML = rows.map((row, idx) => {
      const e1 = row.eventos.ENTRADA_JORNADA;
      const e2 = row.eventos.SALIDA_COMIDA;
      const e3 = row.eventos.REGRESO_COMIDA;
      const e4 = row.eventos.SALIDA_JORNADA;

      let minutos = 0;
      if (e1 && e4) {
        minutos = Math.max(0, timeStrToMinutes(e4.hora) - timeStrToMinutes(e1.hora));
        if (!comidaCuenta && e2 && e3) {
          minutos = Math.max(0, minutos - Math.max(0, timeStrToMinutes(e3.hora) - timeStrToMinutes(e2.hora)));
        }
      }

      if (e1) {
        const dow = new Date(row.fecha + "T12:00:00").getDay();
        const esperado = dow === 6 ? empresaConfig?.horario_sab_inicio : empresaConfig?.horario_lv_inicio;
        if (esperado && timeStrToMinutes(e1.hora) > timeStrToMinutes(esperado.slice(0, 5)) + tol) {
          row.notas.push("Retardo");
        }
      }

      const horasDia = +(minutos / 60).toFixed(2);
      const semanaKey = `${getWeekMonday(row.fecha)}|${row.empId}`;
      if (!semanal[semanaKey]) {
        semanal[semanaKey] = { semana: getWeekMonday(row.fecha), nombre: row.nombre, dias: 0, horas: 0 };
      }
      if (minutos > 0) semanal[semanaKey].dias += 1;
      semanal[semanaKey].horas += horasDia;

      const fmtEv = (ev) => ev ? `${ev.hora} <span class="text-[10px] text-slate-400">(${ev.fuente})</span>` : "—";

      lastReportRows.push({
        fecha: row.fecha, nombre: row.nombre,
        entrada: e1 ? `${e1.hora} (${e1.fuente})` : "",
        salComida: e2 ? `${e2.hora} (${e2.fuente})` : "",
        regComida: e3 ? `${e3.hora} (${e3.fuente})` : "",
        salida: e4 ? `${e4.hora} (${e4.fuente})` : "",
        horasDia, notas: row.notas.join(" | ")
      });

      return `
        <tr class="border-b hover:bg-slate-50">
          <td class="p-2 font-mono">${row.fecha}</td>
          <td class="p-2 font-medium">${esc(row.nombre)}</td>
          <td class="p-2 font-mono">${fmtEv(e1)}</td>
          <td class="p-2 font-mono">${fmtEv(e2)}</td>
          <td class="p-2 font-mono">${fmtEv(e3)}</td>
          <td class="p-2 font-mono">${fmtEv(e4)}</td>
          <td class="p-2 font-bold">${horasDia.toFixed(2)} h</td>
          <td class="p-2 text-slate-600">${esc(row.notas.join(" | ") || "Normal")}</td>
          <td class="p-2 no-print">
            ${row.origRegs.length ? `<button data-idx="${idx}" class="btn-ver-evidencia text-[#0B1C3D] underline">Ver (${row.origRegs.length})</button>` : "—"}
          </td>
        </tr>
      `;
    }).join("") || `<tr><td colspan="9" class="p-4 text-center text-slate-400">Sin registros en este periodo.</td></tr>`;

    diarioBody.querySelectorAll(".btn-ver-evidencia").forEach((b) => {
      b.onclick = () => showEvidenciaModal(rows[Number(b.dataset.idx)].origRegs);
    });

    const semBody = document.getElementById("rep-semanal-body");
    semBody.innerHTML = Object.values(semanal).map((s) => {
      const ord = Math.min(s.horas, maxSemanal);
      const ext = Math.max(0, s.horas - maxSemanal);
      const pct = Math.min(100, Math.round((s.horas / maxSemanal) * 100));
      const barColor = ext > 0 ? "bg-rose-600" : pct >= 90 ? "bg-amber-500" : "bg-emerald-600";
      return `
        <tr class="border-b">
          <td class="p-2 font-mono">Sem. ${s.semana}</td>
          <td class="p-2 font-medium">${esc(s.nombre)}</td>
          <td class="p-2">${s.dias}</td>
          <td class="p-2 font-semibold text-emerald-700">${ord.toFixed(2)} h</td>
          <td class="p-2 font-semibold ${ext > 0 ? "text-rose-600" : "text-slate-500"}">${ext.toFixed(2)} h</td>
          <td class="p-2">
            <div class="font-bold">${s.horas.toFixed(2)} / ${maxSemanal} h</div>
            <div class="w-28 bg-slate-200 rounded-full h-1.5 mt-1 overflow-hidden">
              <div class="${barColor} h-1.5" style="width:${pct}%"></div>
            </div>
          </td>
        </tr>
      `;
    }).join("") || `<tr><td colspan="6" class="p-4 text-center text-slate-400">Sin datos semanales.</td></tr>`;

    const detBody = document.getElementById("rep-detallado-body");
    detBody.innerHTML = lastDetailedRegs.map((r) => `
      <tr class="border-b hover:bg-slate-50">
        <td class="p-2 font-mono">#${r.id}</td>
        <td class="p-2 font-mono">${r.fecha_local}</td>
        <td class="p-2 font-mono font-bold text-[#0B1C3D]">${fmtHoraMX(r.fecha_hora_servidor)}</td>
        <td class="p-2 font-medium">${esc(nameMap[r.empleado_id] || "Usuario")}</td>
        <td class="p-2">${esc(EVENT_LABELS[r.tipo_evento] || r.tipo_evento)}</td>
        <td class="p-2 text-xs">
          <span class="font-semibold">${esc(r.metodo_validacion || "FOTO_QR")}</span>
          ${r.distancia_metros !== null ? `<span class="block text-[10px] text-slate-500">${r.distancia_metros} m</span>` : ""}
        </td>
        <td class="p-2 text-[10px] text-slate-500 max-w-[140px] break-words">${esc(r.dispositivo_info || "—")}</td>
        <td class="p-2 font-mono text-[10px] text-slate-600 max-w-[170px] break-all">${esc(r.hash_integridad)}</td>
        <td class="p-2" id="selfie-cell-${r.id}">
          <span class="text-[10px] text-slate-400">Cargando...</span>
        </td>
      </tr>
    `).join("") || `<tr><td colspan="9" class="p-4 text-center text-slate-400">Sin checadas individuales en este periodo.</td></tr>`;

    if (lastDetailedRegs.length > 0 && lastDetailedRegs.length <= 60) {
      await cargarSelfiesEnTablaDetallada();
    }
  }

  async function cargarSelfiesEnTablaDetallada() {
    if (!lastDetailedRegs.length || selfiesLoadedInTable) return;
    const statusEl = document.getElementById("rep-print-status");
    statusEl.textContent = "Cargando selfies desde el servidor...";
    statusEl.classList.remove("hidden");

    const urlMap = await getSignedUrlsMap(lastDetailedRegs.map((r) => r.foto_path));
    lastDetailedRegs.forEach((r) => {
      const cell = document.getElementById(`selfie-cell-${r.id}`);
      if (cell && urlMap[r.foto_path]) {
        const nombre = (lastNameMap[r.empleado_id] || "Usuario").replace(/\s+/g, "_");
        const hora = fmtHoraMX(r.fecha_hora_servidor).replace(/:/g, "-");
        cell.innerHTML = `
          <div class="flex flex-col items-center gap-1">
            <img src="${urlMap[r.foto_path]}" alt="Selfie #${r.id}" class="w-16 h-16 object-cover rounded-lg border" />
            <button data-path="${esc(r.foto_path)}" data-fname="${esc(`${nombre}_${r.fecha_local}_${hora}.jpg`)}"
              class="no-print btn-dl-tbl text-[10px] text-[#0B1C3D] underline">Guardar</button>
          </div>
        `;
      }
    });
    document.querySelectorAll(".btn-dl-tbl").forEach((b) => {
      b.onclick = () => descargarSelfie(b.dataset.path, b.dataset.fname);
    });
    const imgs = Array.from(document.querySelectorAll("#rep-detallado-body img"));
    await Promise.all(imgs.map((img) => {
      if (img.complete) return Promise.resolve();
      return new Promise((res) => { img.onload = res; img.onerror = res; });
    }));
    selfiesLoadedInTable = true;
    statusEl.classList.add("hidden");
  }

  document.getElementById("btn-cargar-selfies-tabla").addEventListener("click", cargarSelfiesEnTablaDetallada);

  document.getElementById("btn-print-con-selfies").addEventListener("click", async () => {
    if (!lastDetailedRegs.length && !lastReportRows.length) return alert("Primero consulta un periodo con registros.");
    await cargarSelfiesEnTablaDetallada();
    setTimeout(() => window.print(), 150);
  });

  document.getElementById("btn-print-stps").addEventListener("click", () => window.print());

  async function showEvidenciaModal(origRegs) {
    const box = document.getElementById("evidencia-content");
    box.innerHTML = `<p class="text-sm text-slate-500">Cargando selfies seguras...</p>`;
    document.getElementById("modal-evidencia").classList.remove("hidden");

    const urlMap = await getSignedUrlsMap(origRegs.map((r) => r.foto_path));
    box.innerHTML = origRegs.map((r) => {
      const url = urlMap[r.foto_path];
      const hora = fmtHoraMX(r.fecha_hora_servidor).replace(/:/g, "-");
      const nombre = (lastNameMap[r.empleado_id] || "Usuario").replace(/\s+/g, "_");
      return `
        <div class="border rounded-xl p-3 flex gap-3 items-center bg-slate-50">
          ${url ? `<img src="${url}" class="w-20 h-20 object-cover rounded-lg border shrink-0" />` : `<div class="w-20 h-20 bg-slate-200 rounded-lg"></div>`}
          <div class="text-xs space-y-1 min-w-0 flex-1">
            <div class="font-bold text-sm">${esc(EVENT_LABELS[r.tipo_evento])}</div>
            <div>Servidor: <strong>${fmtFechaHoraMX(r.fecha_hora_servidor)}</strong></div>
            <div>Método: <strong>${esc(r.metodo_validacion || "FOTO_QR")}</strong> ${r.distancia_metros !== null ? `(${r.distancia_metros} m)` : ""}</div>
            <div class="text-slate-500 break-all">Hash: ${esc(r.hash_integridad)}</div>
            ${r.foto_path ? `<button data-path="${esc(r.foto_path)}" data-fname="${esc(`${nombre}_${r.fecha_local}_${hora}.jpg`)}" class="btn-dl-mod text-[11px] bg-white border px-2 py-0.5 rounded text-[#0B1C3D] font-medium">Descargar foto</button>` : ""}
          </div>
        </div>
      `;
    }).join("");

    box.querySelectorAll(".btn-dl-mod").forEach((b) => {
      b.onclick = () => descargarSelfie(b.dataset.path, b.dataset.fname);
    });
  }

  document.getElementById("btn-close-evidencia").addEventListener("click", () => {
    document.getElementById("modal-evidencia").classList.add("hidden");
  });

  document.getElementById("btn-export-csv").addEventListener("click", () => {
    if (!lastReportRows.length) return alert("No hay datos para exportar.");
    const headers = ["Fecha", "Empleado", "Entrada", "Salida Comida", "Regreso Comida", "Salida Final", "Horas Dia", "Observaciones"];
    const lines = [headers.join(",")].concat(
      lastReportRows.map((r) => [r.fecha, r.nombre, r.entrada, r.salComida, r.regComida, r.salida, r.horasDia, r.notas]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))
    );
    const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `Profesionales_Opticos_Resumen_${hoyISO()}.csv`;
    a.click();
  });

  document.getElementById("btn-export-csv-detallado").addEventListener("click", () => {
    if (!lastDetailedRegs.length && !lastApprovedIncs.length) return alert("No hay checadas individuales para exportar.");
    const headers = [
      "Tipo Registro", "ID", "Fecha", "Hora Exacta Servidor", "Empleado",
      "Evento", "Metodo Validacion", "Distancia (m)", "Latitud", "Longitud",
      "Dispositivo", "Archivo Selfie", "Hash Anterior", "Hash Integridad SHA-256", "Motivo/Nota"
    ];
    const regLines = lastDetailedRegs.map((r) => [
      "CHECADA_ORIGINAL",
      r.id,
      r.fecha_local,
      fmtHoraMX(r.fecha_hora_servidor),
      lastNameMap[r.empleado_id] || "Usuario",
      EVENT_LABELS[r.tipo_evento] || r.tipo_evento,
      r.metodo_validacion || "FOTO_QR",
      r.distancia_metros ?? "",
      r.latitud ?? "",
      r.longitud ?? "",
      r.dispositivo_info || "",
      r.foto_path || "",
      r.hash_anterior || "",
      r.hash_integridad || "",
      ""
    ]);
    const incLines = lastApprovedIncs.map((i) => [
      "INCIDENCIA_APROBADA",
      `INC-${i.id}`,
      i.fecha_afectada,
      i.hora_manual || "",
      lastNameMap[i.empleado_id] || "Usuario",
      i.evento_corregido ? (EVENT_LABELS[i.evento_corregido] || i.evento_corregido) : i.tipo,
      "Autorizacion Administrativa", "", "", "",
      "Panel Admin", "", "", "",
      `${i.tipo}: ${i.motivo}`
    ]);
    const allLines = [headers].concat(regLines, incLines).map((row) =>
      row.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")
    );
    const blob = new Blob(["\uFEFF" + allLines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `Profesionales_Opticos_Historial_Detallado_${hoyISO()}.csv`;
    a.click();
  });

  // =========================================================
  // INCIDENCIAS (ADMIN / ENCARGADO)
  // =========================================================
  async function loadAdminIncidencias() {
    document.getElementById("adm-inc-fecha").value = hoyISO();
    const { data: emps } = await sb.from("perfiles").select("id, nombre_completo").order("nombre_completo");
    const nameMap = Object.fromEntries((emps || []).map((e) => [e.id, e.nombre_completo]));

    document.getElementById("adm-inc-emp").innerHTML = (emps || [])
      .map((e) => `<option value="${e.id}">${esc(e.nombre_completo)}</option>`).join("");

    const { data: incs } = await sb.from("incidencias_ajustes").select("*").order("creado_en", { ascending: false }).limit(40);
    const list = document.getElementById("adm-inc-list");
    list.innerHTML = (incs || []).map((i) => `
      <div class="border rounded-xl p-3 flex flex-wrap justify-between items-center gap-2">
        <div>
          <div class="font-semibold">${esc(nameMap[i.empleado_id] || "Empleado")} — ${esc(i.tipo)} (${i.fecha_afectada})</div>
          <div class="text-xs text-slate-600">
            ${i.evento_corregido ? `Ajuste: ${EVENT_LABELS[i.evento_corregido]} a las ${i.hora_manual} | ` : ""}
            Motivo: ${esc(i.motivo)}
          </div>
        </div>
        <div class="flex items-center gap-2">
          ${i.estatus === "PENDIENTE" ? `
            <button data-id="${i.id}" data-st="APROBADA" class="btn-res-inc bg-emerald-600 text-white text-xs px-3 py-1 rounded-lg">Aprobar</button>
            <button data-id="${i.id}" data-st="RECHAZADA" class="btn-res-inc bg-rose-600 text-white text-xs px-3 py-1 rounded-lg">Rechazar</button>
          ` : `<span class="text-xs font-bold px-2 py-1 rounded ${i.estatus === "APROBADA" ? "bg-emerald-100 text-emerald-800" : "bg-red-100 text-red-800"}">${i.estatus}</span>`}
        </div>
      </div>
    `).join("") || `<p class="text-slate-400">Sin incidencias registradas.</p>`;

    list.querySelectorAll(".btn-res-inc").forEach((b) => {
      b.onclick = async () => {
        await sb.rpc("resolver_incidencia", { p_incidencia_id: Number(b.dataset.id), p_estatus: b.dataset.st });
        loadAdminIncidencias();
      };
    });
  }

  document.getElementById("form-admin-incidencia").addEventListener("submit", async (e) => {
    e.preventDefault();
    const { error } = await sb.rpc("crear_incidencia", {
      p_empleado_id: document.getElementById("adm-inc-emp").value,
      p_fecha: document.getElementById("adm-inc-fecha").value,
      p_tipo: document.getElementById("adm-inc-tipo").value,
      p_hora: document.getElementById("adm-inc-hora").value || null,
      p_evento: document.getElementById("adm-inc-evento").value || null,
      p_motivo: document.getElementById("adm-inc-motivo").value.trim()
    });
    if (error) return alert("Error: " + error.message);
    e.target.reset();
    loadAdminIncidencias();
  });

  // =========================================================
  // EMPLEADOS Y ACUERDOS LEGALES (SOLO DUEÑO)
  // =========================================================
  async function loadEmpleadosPanel() {
    const [{ data: emps }, { data: acepts }] = await Promise.all([
      sb.from("perfiles").select("*").order("creado_en"),
      sb.from("aceptaciones_legales").select("*")
    ]);
    const aceptMap = Object.fromEntries((acepts || []).map((a) => [a.empleado_id, a]));
    const box = document.getElementById("lista-empleados");

    box.innerHTML = (emps || []).map((e) => {
      const ac = aceptMap[e.id];
      return `
        <div class="border rounded-xl p-3 flex flex-wrap justify-between items-center gap-2">
          <div>
            <div class="font-bold">${esc(e.nombre_completo)} <span class="text-xs font-normal text-slate-500">(${esc(e.rol)} · ${esc(e.puesto)})</span></div>
            <div class="text-xs text-slate-500">${esc(e.correo)} · ${e.activo ? "Activo" : "Inactivo"}</div>
          </div>
          <div class="flex items-center gap-2">
            ${ac ? `<button data-uid="${e.id}" class="btn-ver-acuerdo text-xs bg-slate-100 text-[#0B1C3D] border border-slate-300 px-2.5 py-1 rounded-lg">Ver Acuerdo Firmado ✓</button>`
                 : `<span class="text-xs text-amber-700 bg-amber-50 px-2 py-1 rounded">Pendiente de firma</span>`}
            ${e.id !== currentUser.id ? `
              <button data-uid="${e.id}" data-act="${!e.activo}" class="btn-toggle-emp text-xs bg-slate-100 hover:bg-slate-200 px-2.5 py-1 rounded-lg">
                ${e.activo ? "Desactivar" : "Reactivar"}
              </button>
            ` : ""}
          </div>
        </div>
      `;
    }).join("");

    box.querySelectorAll(".btn-toggle-emp").forEach((b) => {
      b.onclick = async () => {
        await sb.from("perfiles").update({ activo: b.dataset.act === "true" }).eq("id", b.dataset.uid);
        loadEmpleadosPanel();
      };
    });

    box.querySelectorAll(".btn-ver-acuerdo").forEach((b) => {
      b.onclick = () => {
        const emp = emps.find((x) => x.id === b.dataset.uid);
        const ac = aceptMap[b.dataset.uid];
        document.getElementById("acuerdo-detalle").innerHTML = `
          <p><strong>Empresa:</strong> Profesionales Ópticos</p>
          <p><strong>Trabajador:</strong> ${esc(emp.nombre_completo)} (${esc(emp.correo)})</p>
          <p><strong>Versión del Acuerdo:</strong> ${esc(ac.version_documento)}</p>
          <p><strong>Aceptó Acuerdo LFT Art. 132 XXXIV y Aviso de Privacidad:</strong> SÍ</p>
          <p><strong>Fecha y Hora de Firma:</strong> ${fmtFechaHoraMX(ac.aceptado_en)}</p>
          <div class="border rounded-xl p-2 bg-slate-50 text-center">
            <p class="text-xs text-slate-500 mb-1">Firma digital registrada:</p>
            <img src="${ac.firma_base64}" class="max-h-28 mx-auto" />
          </div>
        `;
        document.getElementById("modal-acuerdo").classList.remove("hidden");
      };
    });
  }

  document.getElementById("btn-close-acuerdo").addEventListener("click", () => {
    document.getElementById("modal-acuerdo").classList.add("hidden");
  });

  document.getElementById("form-new-emp").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("new-emp-msg");
    msg.textContent = "Creando usuario...";
    const nombre = document.getElementById("new-emp-name").value.trim();
    const puesto = document.getElementById("new-emp-puesto").value.trim() || "Colaborador";
    const email = document.getElementById("new-emp-email").value.trim();
    const password = document.getElementById("new-emp-pass").value;
    const rol = document.getElementById("new-emp-rol").value;

    const tempSb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const { data, error } = await tempSb.auth.signUp({ email, password });
    if (error || !data.user) {
      msg.textContent = "Error al registrar acceso: " + (error?.message || "Verifica el correo.");
      msg.className = "text-xs text-red-600";
      return;
    }

    const { error: pErr } = await sb.from("perfiles").insert({
      id: data.user.id, nombre_completo: nombre, correo: email, rol, puesto, activo: true
    });
    if (pErr) {
      msg.textContent = "Error al guardar perfil: " + pErr.message;
      msg.className = "text-xs text-red-600";
      return;
    }

    msg.textContent = `✓ Usuario ${nombre} creado. Ya puede ingresar con su correo y PIN.`;
    msg.className = "text-xs text-emerald-700 font-medium";
    e.target.reset();
    loadEmpleadosPanel();
  });

  // =========================================================
  // CONFIGURACIÓN EMPRESA Y UBICACIÓN GPS (SOLO DUEÑO)
  // =========================================================
  function loadConfigPanel() {
    if (!empresaConfig) return;
    document.getElementById("cfg-max-horas").value = empresaConfig.jornada_semanal_max_horas;
    document.getElementById("cfg-tolerancia").value = empresaConfig.tolerancia_retardo_min;
    document.getElementById("cfg-lv-ini").value = empresaConfig.horario_lv_inicio.slice(0, 5);
    document.getElementById("cfg-lv-fin").value = empresaConfig.horario_lv_fin.slice(0, 5);
    document.getElementById("cfg-sab-ini").value = empresaConfig.horario_sab_inicio.slice(0, 5);
    document.getElementById("cfg-sab-fin").value = empresaConfig.horario_sab_fin.slice(0, 5);
    document.getElementById("cfg-comida-cuenta").checked = empresaConfig.comida_cuenta_en_jornada;
    document.getElementById("cfg-lat").value = empresaConfig.latitud_sucursal ?? 18.9210309;
    document.getElementById("cfg-lng").value = empresaConfig.longitud_sucursal ?? -99.2262392;
    document.getElementById("cfg-radio").value = empresaConfig.radio_max_metros ?? 200;
    document.getElementById("cfg-permitir-gps").checked = empresaConfig.permitir_solo_foto_gps ?? true;
  }

  document.getElementById("btn-usar-mi-ubicacion").addEventListener("click", () => {
    const msg = document.getElementById("cfg-msg");
    if (!navigator.geolocation) return alert("Tu dispositivo no soporta GPS.");
    msg.textContent = "Leyendo GPS actual...";
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        document.getElementById("cfg-lat").value = pos.coords.latitude.toFixed(7);
        document.getElementById("cfg-lng").value = pos.coords.longitude.toFixed(7);
        msg.textContent = "Ubicación leída ✓ (presiona Guardar Configuración)";
      },
      () => { msg.textContent = "No se pudo leer el GPS. Revisa los permisos."; },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });

  document.getElementById("form-config").addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      jornada_semanal_max_horas: Number(document.getElementById("cfg-max-horas").value),
      tolerancia_retardo_min: Number(document.getElementById("cfg-tolerancia").value),
      horario_lv_inicio: document.getElementById("cfg-lv-ini").value,
      horario_lv_fin: document.getElementById("cfg-lv-fin").value,
      horario_sab_inicio: document.getElementById("cfg-sab-ini").value,
      horario_sab_fin: document.getElementById("cfg-sab-fin").value,
      comida_cuenta_en_jornada: document.getElementById("cfg-comida-cuenta").checked,
      latitud_sucursal: Number(document.getElementById("cfg-lat").value),
      longitud_sucursal: Number(document.getElementById("cfg-lng").value),
      radio_max_metros: Number(document.getElementById("cfg-radio").value),
      permitir_solo_foto_gps: document.getElementById("cfg-permitir-gps").checked,
      actualizado_en: new Date().toISOString()
    };
    const { data, error } = await sb.from("configuracion_empresa").update(payload).eq("id", 1).select().single();
    const msg = document.getElementById("cfg-msg");
    if (error) { msg.textContent = "Error: " + error.message; return; }
    empresaConfig = data;
    msg.textContent = "Configuración guardada ✓";
  });

  init();
})();
