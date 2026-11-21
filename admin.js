// =====================================================================
// DuoRifa — Panel Admin (varias rifas; ver raffles-config.js)
// Las compras se cargan por páginas para no gastar lecturas de Firebase.
// =====================================================================
import { db, auth } from "./firebase-config.js";
import {
  signInWithEmailAndPassword, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import {
  collection, onSnapshot, doc, runTransaction, arrayUnion, arrayRemove,
  query, where, orderBy, limit, startAfter, getDocs, getCountFromServer, increment
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";
import { RAFFLES, raffleOf } from "./raffles-config.js";

const PAGE = 20; // compras por página
const STATUS_PENDING = "pendiente";
const STATUS_VERIFIED = "verificado";

const formatMoney = (n) => `RD$${(n || 0).toLocaleString("es-DO")}`;

// Escapa TODO texto que viene de la base de datos antes de mostrarlo.
function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

// Solo se acepta como comprobante una imagen en base64 (data:image/...)
const safeProofSrc = (v) =>
  typeof v === "string" && v.startsWith("data:image/") ? v : "";

// Un número de boleto válido son exactamente 5 dígitos
const isValidTicketNumber = (n) => typeof n === "string" && /^\d{5}$/.test(n);

const formatDate = (createdAt) =>
  createdAt?.toDate
    ? createdAt.toDate().toLocaleString("es-DO", { dateStyle: "short", timeStyle: "short" })
    : "";

// Referencia a un documento de configuración de una rifa
const rdoc = (r, key) => doc(db, "raffle", r.docs[key]);

// ------------------- ELEMENTOS -------------------
const loginScreen = document.getElementById("loginScreen");
const panelScreen = document.getElementById("panelScreen");
const loginForm = document.getElementById("loginForm");
const loginBtn = document.getElementById("loginBtn");
const loginError = document.getElementById("loginError");
const userEmailEl = document.getElementById("userEmail");
const logoutBtn = document.getElementById("logoutBtn");

const ticketsList = document.getElementById("ticketsList");
const statPending = document.getElementById("statPending");
const statVerified = document.getElementById("statVerified");
const statTickets = document.getElementById("statTickets");
const tabs = document.querySelectorAll(".admin-tab");

const proofModal = document.getElementById("proofModal");
const proofModalImg = document.getElementById("proofModalImg");
const proofModalClose = document.getElementById("proofModalClose");
const proofModalCloseBtn = document.getElementById("proofModalCloseBtn");

const winnerNumberInput = document.getElementById("winnerNumberInput");
const winnerSearchBtn = document.getElementById("winnerSearchBtn");
const winnerResult = document.getElementById("winnerResult");

// ------------------- ESTADO -------------------
const RAFFLE_IDS = Object.keys(RAFFLES);
const DEFAULT_ID = RAFFLE_IDS[0]; // las compras viejas (sin raffleId) son de esta rifa (Kia)
let currentRaffleId = DEFAULT_ID;
let currentFilter = STATUS_PENDING;
let tickets = [];       // compras cargadas en pantalla
let lastDoc = null;     // para pedir la página siguiente
let hasMore = false;
let loading = false;
let viewToken = 0;      // evita mezclar resultados de la LISTA al cambiar de rifa o pestaña
let countToken = 0;     // token propio de los contadores (antes compartían viewToken y se descartaban)
let searchToken = 0;    // evita que dos búsquedas de ganador se pisen
let unsubStats = null;

const visibleTickets = () => tickets.filter((t) => raffleOf(t).id === currentRaffleId);

// =====================================================================
// SELECTOR DE RIFA (se crea desde aquí, justo encima de las pestañas)
// =====================================================================
(function buildRaffleSelector() {
  const anchor = tabs[0]?.parentElement;
  if (!anchor) return;

  const wrap = document.createElement("div");
  wrap.style.cssText = "display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 14px;";

  const label = document.createElement("label");
  label.htmlFor = "raffleSelect";
  label.textContent = "Rifa:";
  label.style.cssText = "font-weight:700;";

  const select = document.createElement("select");
  select.id = "raffleSelect";
  select.style.cssText = "padding:10px 12px;border-radius:10px;font:inherit;max-width:100%;";
  Object.values(RAFFLES).forEach((r) => {
    const opt = document.createElement("option");
    opt.value = r.id;
    opt.textContent = r.name;
    select.appendChild(opt);
  });
  select.value = currentRaffleId;
  select.addEventListener("change", () => {
    currentRaffleId = select.value;
    watchStats();
    refreshCounts();
    loadTickets(true);
    refreshWinnerSearch();
  });

  wrap.append(label, select);
  anchor.parentNode.insertBefore(wrap, anchor);
})();

// =====================================================================
// LOGIN / LOGOUT
// =====================================================================
loginForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  loginBtn.disabled = true;
  loginBtn.textContent = "Entrando...";

  const email = document.getElementById("loginEmail").value.trim();
  const password = document.getElementById("loginPassword").value;

  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    console.error(err);
    loginError.textContent = "Correo o contraseña incorrectos.";
    loginError.hidden = false;
  } finally {
    loginBtn.disabled = false;
    loginBtn.textContent = "Entrar";
  }
});

logoutBtn?.addEventListener("click", async () => {
  await signOut(auth);
});

onAuthStateChanged(auth, (user) => {
  if (user) {
    loginScreen.hidden = true;
    panelScreen.hidden = false;
    userEmailEl.textContent = user.email;
    watchStats();
    refreshCounts();
    loadTickets(true);
  } else {
    loginScreen.hidden = false;
    panelScreen.hidden = true;
    if (unsubStats) { unsubStats(); unsubStats = null; }

    // Se invalida todo lo que esté en vuelo y se limpia lo que quedó en pantalla
    viewToken++; countToken++; searchToken++;
    tickets = []; lastDoc = null; hasMore = false; loading = false;
    ticketsList.innerHTML = "";
    statPending.textContent = "0";
    statVerified.textContent = "0";
    statTickets.textContent = "0";
    if (winnerResult) { winnerResult.hidden = true; winnerResult.innerHTML = ""; }
    if (winnerNumberInput) winnerNumberInput.value = "";
    closeProofModal();
  }
});

// =====================================================================
// CONTADORES
// - "Boletos vendidos": se lee de raffle/stats (o stats_iphone), 1 lectura.
// - Pendientes y Verificados: consultas de conteo (1 lectura por cada 1,000).
// =====================================================================
function watchStats() {
  if (unsubStats) unsubStats();
  const raffleId = currentRaffleId;
  unsubStats = onSnapshot(rdoc(RAFFLES[raffleId], "stats"), (s) => {
    const n = s.exists() ? s.data().verifiedCount || 0 : 0;
    statTickets.textContent = n.toLocaleString("es-DO");
    // soldCount = cuántos números ha repartido el sistema (sirve para detectar compras falsas)
    soldCountByRaffle[raffleId] = s.exists() ? s.data().soldCount || 0 : 0;
    if (tickets.length) renderTickets();
  }, console.error);
}

// =====================================================================
// DETECCIÓN DE COMPRAS SOSPECHOSAS (solo en compras PENDIENTES)
// El sistema reparte los números en una secuencia fija (raffles-config.js → lcg).
// Una compra legítima recibe números SEGUIDOS de esa secuencia (al final de la
// lista) y, si hubo compras eliminadas, algunos números reciclados al principio.
// Se marca como sospechosa si:
//  1) trae números que el sistema todavía no ha repartido, o
//  2) trae un número bendecido que no está en su tramo de números seguidos, o
//  3) trae un número bendecido que también aparece en otra compra.
// No es infalible, pero detecta los intentos comunes de elegir números a mano.
// =====================================================================
const soldCountByRaffle = {};
const dupCheck = {};   // ticketId -> { done, dupes: [números repetidos en otras compras] }

function modInverse(a, m) {
  let [r0, r1, s0, s1] = [a % m, m, 1, 0];
  while (r1) { const q = Math.floor(r0 / r1); [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; }
  return ((s0 % m) + m) % m;
}
const invCache = {};
function indexOfNumber(n, r) {
  const m = r.total, [a, b] = r.lcg;
  if (invCache[r.id] === undefined) invCache[r.id] = modInverse(a, m);
  return (((Number(n) - b) % m + m) % m) * invCache[r.id] % m;
}

function analyzeTicket(t) {
  if (t.status !== STATUS_PENDING) return [];
  const r = raffleOf(t);
  const nums = Array.isArray(t.ticketNumbers) ? t.ticketNumbers : [];
  const issues = [];

  if (!nums.every(isValidTicketNumber)) issues.push("trae números con formato inválido");
  if (new Set(nums).size !== nums.length) issues.push("trae números repetidos");
  if (issues.length) return issues;

  const idx = nums.map((n) => indexOfNumber(n, r));

  // 1) Números que el sistema aún no ha repartido
  const sold = soldCountByRaffle[r.id];
  if (sold !== undefined) {
    const notIssued = nums.filter((n, i) => idx[i] >= sold);
    if (notIssued.length) issues.push(`trae ${notIssued.length} número(s) que el sistema todavía no ha repartido (ej. ${notIssued.slice(0, 3).join(", ")})`);
  }

  // 2) Tramo de números seguidos al final de la lista
  let start = idx.length - 1;
  while (start > 0 && idx[start - 1] === idx[start] - 1) start--;
  const blessedOutside = nums.filter((n, i) => i < start && r.blessed.includes(n));
  if (blessedOutside.length) issues.push(`el bendecido ${blessedOutside.join(", ")} no está en su tramo de números asignados`);

  // 3) Bendecido repetido en otra compra
  const dc = dupCheck[t.id];
  if (dc?.dupes?.length) issues.push(`el bendecido ${dc.dupes.join(", ")} también aparece en otra compra`);

  return issues;
}

// Para compras pendientes con bendecidos: revisa si ese bendecido está en otra
// compra (1 consulta pequeña por bendecido; se hace una sola vez por compra).
function checkBlessedDuplicates(list) {
  list.forEach((t) => {
    if (t.status !== STATUS_PENDING || dupCheck[t.id]) return;
    const r = raffleOf(t);
    const blessed = (t.ticketNumbers || []).filter((n) => r.blessed.includes(n));
    if (!blessed.length) { dupCheck[t.id] = { done: true, dupes: [] }; return; }
    dupCheck[t.id] = { done: false, dupes: [] };
    Promise.all(blessed.map((n) =>
      getDocs(query(collection(db, "tickets"), where("ticketNumbers", "array-contains", n)))
        .then((snap) => snap.docs.some((d) => d.id !== t.id && raffleOf(d.data()).id === r.id) ? n : null)
    )).then((res) => {
      dupCheck[t.id] = { done: true, dupes: res.filter(Boolean) };
      if (dupCheck[t.id].dupes.length) renderTickets();
    }).catch((err) => { console.error(err); dupCheck[t.id] = { done: true, dupes: [] }; });
  });
}

async function countTickets(status, raffleId) {
  const c = [];
  if (raffleId) c.push(where("raffleId", "==", raffleId));
  c.push(where("status", "==", status));
  const snap = await getCountFromServer(query(collection(db, "tickets"), ...c));
  return snap.data().count;
}

// Las compras viejas no tienen raffleId y cuentan como Kia:
// Kia = total - lo que pertenece a las demás rifas.
async function countForRaffle(status) {
  if (currentRaffleId !== DEFAULT_ID) return countTickets(status, currentRaffleId);
  const others = RAFFLE_IDS.filter((id) => id !== DEFAULT_ID);
  const [total, ...rest] = await Promise.all([
    countTickets(status),
    ...others.map((id) => countTickets(status, id))
  ]);
  return total - rest.reduce((a, b) => a + b, 0);
}

async function refreshCounts() {
  const token = ++countToken;
  try {
    const [p, v] = await Promise.all([
      countForRaffle(STATUS_PENDING),
      countForRaffle(STATUS_VERIFIED)
    ]);
    if (token !== countToken) return; // llegó una consulta más nueva
    statPending.textContent = p;
    statVerified.textContent = v;
  } catch (err) {
    console.error(err);
  }
}

// =====================================================================
// LISTAR COMPRAS POR PÁGINAS
// =====================================================================
function ticketsQuery(after) {
  const c = [];
  if (currentRaffleId !== DEFAULT_ID) c.push(where("raffleId", "==", currentRaffleId));
  if (currentFilter === STATUS_PENDING) c.push(where("status", "==", STATUS_PENDING));
  if (currentFilter === STATUS_VERIFIED) c.push(where("status", "==", STATUS_VERIFIED));
  c.push(orderBy("createdAt", "desc"));
  if (after) c.push(startAfter(after));
  c.push(limit(PAGE));
  return query(collection(db, "tickets"), ...c);
}

async function loadTickets(reset) {
  if (reset) {
    viewToken++;
    tickets = []; lastDoc = null; hasMore = false; loading = false;
    ticketsList.innerHTML = `<p class="admin-empty">Cargando compras...</p>`;
  } else if (loading) {
    return;
  }
  const token = viewToken;
  loading = true;
  try {
    const snap = await getDocs(ticketsQuery(lastDoc));
    if (token !== viewToken) return;
    snap.docs.forEach((d) => tickets.push({ id: d.id, ...d.data() }));
    if (snap.docs.length) lastDoc = snap.docs[snap.docs.length - 1];
    hasMore = snap.docs.length === PAGE;
    renderTickets();
  } catch (err) {
    console.error(err);
    if (token === viewToken) {
      ticketsList.innerHTML = `<p class="admin-empty">No se pudieron cargar las compras. Si es la primera vez, abre la consola (Ctrl+Shift+J): si pide un índice, abre el enlace que aparece, presiona «Crear índice» y vuelve a probar en unos minutos.</p>`;
    }
  } finally {
    if (token === viewToken) loading = false;
  }
}

function renderTickets() {
  const list = visibleTickets();

  if (list.length === 0 && !hasMore) {
    ticketsList.innerHTML = `<p class="admin-empty">No hay compras en esta categoría.</p>`;
    return;
  }

  checkBlessedDuplicates(list);
  ticketsList.innerHTML = "";
  list.forEach((t) => {
    const isVerified = t.status === STATUS_VERIFIED;
    const card = document.createElement("div");
    card.className = "ticket-card";

    const numbersText = (Array.isArray(t.ticketNumbers) ? t.ticketNumbers : []).join(", ");
    const dateText = formatDate(t.createdAt);
    const safeId = escapeHtml(t.id);
    const issues = analyzeTicket(t);
    if (issues.length) card.style.cssText = "border:2px solid #E2543A;background:rgba(226,84,58,0.08);";
    const warningHtml = issues.length
      ? `<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:rgba(226,84,58,0.18);color:#FF9B85;font-size:0.85rem;font-weight:600;">
           ⚠️ COMPRA SOSPECHOSA — no la verifiques sin revisar:<br>${issues.map((i) => "• " + escapeHtml(i)).join("<br>")}
         </div>`
      : "";

    card.innerHTML = `
      <div class="ticket-info">
        <div class="ticket-name">${escapeHtml(t.fullName || "Sin nombre")} · ${escapeHtml(t.phone || "")}</div>
        <div class="ticket-meta">${escapeHtml(t.quantity || 0)} boletos · ${formatMoney(Number(t.total) || 0)} · ${escapeHtml(t.paymentMethod || "")} ${dateText ? "· " + escapeHtml(dateText) : ""}</div>
        <div class="ticket-numbers">${escapeHtml(numbersText)}</div>
        ${warningHtml}
      </div>
      <div class="ticket-actions">
        <span class="ticket-status ${isVerified ? "verificado" : "pendiente"}">${isVerified ? "Verificado" : "Pendiente"}</span>
        ${isVerified
          ? `<button class="btn btn-unverify" data-id="${safeId}" data-action="unverify">Deshacer</button>`
          : `<button class="btn btn-verify" data-id="${safeId}" data-action="verify">Verificar</button>`
        }
        <button class="btn btn-reject" data-id="${safeId}" data-action="reject">Eliminar</button>
      </div>
    `;

    const proofSrc = safeProofSrc(t.proofImage);
    const img = document.createElement("img");
    img.className = "ticket-thumb";
    img.alt = `Comprobante de ${t.fullName || "cliente"}`;
    if (proofSrc) {
      img.src = proofSrc;
      img.addEventListener("click", () => openProofModal(proofSrc));
    }
    card.prepend(img);

    ticketsList.appendChild(card);
  });

  if (hasMore) {
    const more = document.createElement("button");
    more.className = "btn btn-ghost";
    more.dataset.more = "1";
    more.style.cssText = "display:block;margin:16px auto;";
    more.textContent = "Cargar más";
    ticketsList.appendChild(more);
  }
}

// Un solo listener para todos los botones de la lista (delegación de eventos).
// Se registra una vez; sigue funcionando aunque renderTickets() reescriba el HTML.
ticketsList?.addEventListener("click", (e) => {
  const moreBtn = e.target.closest("[data-more]");
  if (moreBtn) {
    moreBtn.disabled = true;
    loadTickets(false);
    return;
  }

  const btn = e.target.closest("[data-action]");
  if (!btn || !ticketsList.contains(btn)) return;

  const action = btn.dataset.action;
  if (action === "reject") handleReject(btn.dataset.id);
  else handleStatusChange(btn.dataset.id, action, btn);
});

// =====================================================================
// VERIFICAR / DESHACER
// El contador público "verifiedCount" solo se mueve aquí, dentro de una
// transacción, en el documento de stats de la rifa de la compra.
// =====================================================================
async function handleStatusChange(ticketId, action, btn) {
  const newStatus = action === "verify" ? STATUS_VERIFIED : STATUS_PENDING;

  // Doble confirmación si la compra es sospechosa
  if (newStatus === STATUS_VERIFIED) {
    const t = tickets.find((x) => x.id === ticketId);
    const issues = t ? analyzeTicket(t) : [];
    if (issues.length && !confirm(
      "⚠️ ESTA COMPRA ES SOSPECHOSA:\n\n" + issues.map((i) => "• " + i).join("\n") +
      "\n\nPuede que los números se hayan elegido a mano para ganar un premio.\n¿Verificarla de todas formas?"
    )) return;
  }
  if (btn) btn.disabled = true;

  try {
    await runTransaction(db, async (transaction) => {
      const ticketRef = doc(db, "tickets", ticketId);
      const snap = await transaction.get(ticketRef);
      if (!snap.exists()) return;

      const data = snap.data();
      if (data.status === newStatus) return;

      const qty = Number.isInteger(data.quantity) ? data.quantity : 0;
      const r = raffleOf(data);

      transaction.update(ticketRef, { status: newStatus });
      transaction.set(
        rdoc(r, "stats"),
        { verifiedCount: increment(newStatus === STATUS_VERIFIED ? qty : -qty) },
        { merge: true }
      );
    });

    // Se actualiza la lista en pantalla sin volver a leer Firebase
    const t = tickets.find((x) => x.id === ticketId);
    if (t) t.status = newStatus;
    if (currentFilter === STATUS_PENDING || currentFilter === STATUS_VERIFIED) {
      tickets = tickets.filter((x) => x.id !== ticketId);
    }
    renderTickets();
    refreshCounts();
    refreshWinnerSearch();
  } catch (err) {
    console.error(err);
    alert("No se pudo actualizar el estado. Intenta de nuevo.");
    if (btn) btn.disabled = false;
  }
}

// =====================================================================
// ELIMINAR COMPRA FRAUDULENTA (una sola transacción, dentro de su rifa)
// =====================================================================
async function handleReject(ticketId) {
  const ticket = tickets.find((t) => t.id === ticketId);
  if (!ticket) return;

  const numbersText = (Array.isArray(ticket.ticketNumbers) ? ticket.ticketNumbers : []).join(", ");
  const confirmMsg =
    `¿Eliminar esta compra por completo?\n\n` +
    `Rifa: ${raffleOf(ticket).name}\n` +
    `${ticket.fullName || "Sin nombre"} · ${ticket.phone || ""}\n` +
    `Números: ${numbersText}\n\n` +
    `Esta acción NO se puede deshacer. Los números quedarán disponibles ` +
    `para asignarse a otro comprador en una próxima compra.`;

  if (!confirm(confirmMsg)) return;

  try {
    await runTransaction(db, async (transaction) => {
      const ticketRef = doc(db, "tickets", ticketId);
      const snap = await transaction.get(ticketRef);
      if (!snap.exists()) return;

      const data = snap.data();
      const r = raffleOf(data);
      const numbers = (Array.isArray(data.ticketNumbers) ? data.ticketNumbers : [])
        .filter(isValidTicketNumber);
      const blessedToFree = numbers.filter((n) => r.blessed.includes(n));

      if (numbers.length > 0) {
        transaction.set(rdoc(r, "released"), { numbers: arrayUnion(...numbers) }, { merge: true });
      }
      if (data.status === STATUS_VERIFIED && Number.isInteger(data.quantity)) {
        transaction.set(rdoc(r, "stats"), { verifiedCount: increment(-data.quantity) }, { merge: true });
      }
      if (blessedToFree.length > 0) {
        transaction.set(rdoc(r, "blessed"), { claimed: arrayRemove(...blessedToFree) }, { merge: true });
      }
      transaction.delete(ticketRef);
    });

    tickets = tickets.filter((t) => t.id !== ticketId);
    renderTickets();
    refreshCounts();
    refreshWinnerSearch();
  } catch (err) {
    console.error(err);
    alert("No se pudo eliminar la compra. Intenta de nuevo.");
  }
}

// ------------------- TABS -------------------
tabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    tabs.forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    currentFilter = tab.dataset.filter;
    loadTickets(true);
  });
});

// ------------------- MODAL COMPROBANTE -------------------
function openProofModal(src) {
  proofModalImg.src = src;
  proofModal.hidden = false;
}
function closeProofModal() {
  if (!proofModal) return;
  proofModal.hidden = true;
  proofModalImg.src = "";
}
proofModalClose?.addEventListener("click", closeProofModal);
proofModalCloseBtn?.addEventListener("click", closeProofModal);

// =====================================================================
// BUSCAR GANADOR POR NÚMERO DE BOLETO
// Consulta solo ese número en Firebase y se queda con las compras de la
// rifa elegida (el mismo número puede existir en las dos rifas).
// Si hay más de una compra con el mismo número, se avisa (no debería pasar).
// =====================================================================

// Devuelve { num } si es válido, o { error } con el motivo.
function formatWinnerNumber(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return { error: "Escribe un número de boleto válido." };
  if (digits.length > 5) return { error: "El número de boleto tiene máximo 5 dígitos." };
  return { num: digits.padStart(5, "0") };
}

function refreshWinnerSearch() {
  if (winnerResult && !winnerResult.hidden && winnerNumberInput?.value.trim() !== "") {
    searchWinner();
  }
}

function winnerCardHtml(num, match, raffle) {
  const isVerified = match.status === STATUS_VERIFIED;
  const dateText = formatDate(match.createdAt);
  return `
    <div class="winner-card">
      <div class="winner-card-header">
        <span class="winner-number">${escapeHtml(num)}</span>
        <span class="ticket-status ${isVerified ? "verificado" : "pendiente"}">${isVerified ? "Verificado" : "Pendiente"}</span>
      </div>
      <div class="winner-info">
        <p><strong>${escapeHtml(match.fullName || "Sin nombre")}</strong> · ${escapeHtml(match.phone || "")}</p>
        <p>${escapeHtml(match.quantity || 0)} boletos · ${formatMoney(Number(match.total) || 0)} · ${escapeHtml(match.paymentMethod || "")} ${dateText ? "· " + escapeHtml(dateText) : ""}</p>
        <p>Rifa: ${escapeHtml(raffle.name)}</p>
      </div>
      ${!isVerified ? `<p class="winner-warning">⚠️ Esta compra todavía no está verificada. Confirma el pago antes de anunciar al ganador.</p>` : ""}
    </div>
  `;
}

async function searchWinner() {
  if (!winnerResult || !winnerNumberInput) return;

  const token = ++searchToken;
  const { num, error } = formatWinnerNumber(winnerNumberInput.value);
  const raffle = RAFFLES[currentRaffleId];
  winnerResult.hidden = false;

  if (error) {
    winnerResult.innerHTML = `<p class="winner-empty">${escapeHtml(error)}</p>`;
    return;
  }

  winnerResult.innerHTML = `<p class="winner-empty">Buscando...</p>`;
  let matches = [];
  try {
    const snap = await getDocs(query(collection(db, "tickets"), where("ticketNumbers", "array-contains", num)));
    matches = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((t) => raffleOf(t).id === currentRaffleId);
  } catch (err) {
    console.error(err);
    if (token === searchToken) {
      winnerResult.innerHTML = `<p class="winner-empty">No se pudo buscar. Intenta de nuevo.</p>`;
    }
    return;
  }

  if (token !== searchToken) return; // hubo una búsqueda más reciente

  if (matches.length === 0) {
    winnerResult.innerHTML = `<p class="winner-empty">El número <strong>${escapeHtml(num)}</strong> no fue vendido a nadie en la rifa «${escapeHtml(raffle.name)}».</p>`;
    return;
  }

  let html = "";
  if (matches.length > 1) {
    html += `<p class="winner-warning">⚠️ El número ${escapeHtml(num)} aparece en ${matches.length} compras. No debería ocurrir: revisa cuál es la válida antes de anunciar al ganador.</p>`;
  }
  html += matches.map((m) => winnerCardHtml(num, m, raffle)).join("");
  winnerResult.innerHTML = html;
}

winnerSearchBtn?.addEventListener("click", searchWinner);
winnerNumberInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    searchWinner();
  }
});