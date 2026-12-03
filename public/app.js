// Connects the browser forms and buttons to the API for login, availability, bookings, and admin actions.

let token = "";
let profile = null;
const pendingKeys = new Map();
const instructorNames = new Map();
const element = (id) => document.getElementById(id);
function notice(message, error = false) {
  element("notice").textContent = message;
  element("notice").dataset.error = String(error);
}
async function api(path, method = "GET", body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const identity = `${profile?.userId}:${method}:${path}:${JSON.stringify(body)}`;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    if (method === "POST" && path !== "/auth/login") {
      if (!pendingKeys.has(identity)) pendingKeys.set(identity, crypto.randomUUID());
      headers["Idempotency-Key"] = pendingKeys.get(identity);
    }
  }
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const value = response.status === 204 ? null : await response.json();
  // Retain the key after network errors/503s: the server might have committed.
  if (response.ok || (response.status >= 400 && response.status < 500)) pendingKeys.delete(identity);
  if (!response.ok) throw new Error(`HTTP ${response.status} ${value.error?.code}: ${value.error?.message}`);
  return value;
}
async function action(button, work) {
  button.disabled = true;
  try { await work(); } catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
}
function form(id, work) {
  element(id).addEventListener("submit", (event) => {
    event.preventDefault();
    const target = event.currentTarget;
    void action(target.querySelector("button"), () => work(target));
  });
}
function showResult(value) { element("result").textContent = JSON.stringify(value, null, 2); }
function line(parent, text, className = "") {
  const p = document.createElement("p"); p.textContent = text; p.className = className; parent.append(p);
}
function emptyList(id, message) {
  const item = document.createElement("li"); item.textContent = message; element(id).append(item);
}
async function loadSlots() {
  const filters = new FormData(element("filters"));
  const query = new URLSearchParams();
  for (const [key, value] of filters) if (value.trim()) query.set(key, value.trim());
  query.set("includeInstructorName", "true");
  const { items } = await api(`/lesson-slots?${query}`);
  const select = element("filters").elements.instructorId;
  const selected = select.value;
  for (const slot of items) instructorNames.set(slot.instructorId, slot.instructorName ?? "Instructor");
  select.replaceChildren(new Option("All instructors", ""));
  for (const [id, name] of [...instructorNames].sort((a, b) => a[1].localeCompare(b[1]))) {
    select.add(new Option(name, id));
  }
  select.value = selected;
  element("slots").replaceChildren();
  if (!items.length) emptyList("slots", "No matching lessons are available.");
  for (const slot of items) {
    const item = document.createElement("li");
    line(item, `${new Date(slot.startsAt).toLocaleString()} – ${new Date(slot.endsAt).toLocaleTimeString()}`);
    line(item, `Instructor: ${slot.instructorName ?? "Instructor"}`);
    const button = document.createElement("button");
    button.textContent = "Book lesson"; button.disabled = profile?.role !== "LEARNER";
    button.addEventListener("click", () => void action(button, async () => {
      showResult(await api("/bookings", "POST", { slotId: slot.slotId }));
      await Promise.all([loadSlots(), loadBookings()]); notice("Lesson booked.");
    }));
    item.append(button); element("slots").append(item);
  }
}
async function loadBookings() {
  element("my-bookings").hidden = profile?.role !== "LEARNER";
  element("bookings").replaceChildren();
  if (profile?.role !== "LEARNER") return;
  const { items } = await api("/bookings?includeInstructorName=true");
  if (!items.length) emptyList("bookings", "You have no bookings yet.");
  for (const booking of items) {
    const item = document.createElement("li");
    line(item, `${booking.instructorName ?? "Driving lesson"} · ${booking.status}`);
    const details = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "Booking details";
    details.append(summary);
    line(details, `Booking ID: ${booking.bookingId}`, "meta");
    line(details, `Slot ID: ${booking.slotId}`, "meta");
    item.append(details);
    if (booking.status === "CONFIRMED") {
      const button = document.createElement("button"); button.textContent = "Cancel booking";
      button.addEventListener("click", () => void action(button, async () => {
        await api(`/bookings/${booking.bookingId}`, "DELETE");
        await Promise.all([loadSlots(), loadBookings()]); notice("Booking cancelled; the slot is available again.");
      }));
      item.append(button);
    }
    element("bookings").append(item);
  }
}
form("login-form", async (target) => {
  const values = Object.fromEntries(new FormData(target));
  const session = await api("/auth/login", "POST", values);
  token = session.accessToken;
  profile = await api("/auth/me");
  target.elements.password.value = "";
  target.hidden = true; element("session").hidden = false;
  element("identity").textContent = `${profile.email} · ${profile.role}`;
  element("admin").hidden = profile.role !== "ADMIN";
  await Promise.all([loadSlots(), loadBookings()]); notice("Signed in.");
});
element("logout").addEventListener("click", () => {
  token = ""; profile = null; pendingKeys.clear();
  element("login-form").hidden = false; element("session").hidden = true; element("admin").hidden = true;
  element("result").textContent = "Signed out.";
  void Promise.all([loadSlots(), loadBookings()]).then(() => notice("Signed out.")).catch((error) => notice(error.message, true));
});
form("filters", async () => { await loadSlots(); notice("Availability refreshed."); });
element("refresh-bookings").addEventListener("click", (event) => void action(event.currentTarget, loadBookings));
form("instructor-form", async (target) => {
  const value = await api("/admin/instructors", "POST", Object.fromEntries(new FormData(target)));
  element("slot-form").elements.instructorId.value = value.instructorId;
  showResult(value); notice("Instructor created. Its ID is ready in the lesson form.");
});
form("slot-form", async (target) => {
  const input = Object.fromEntries(new FormData(target));
  input.startsAt = new Date(input.startsAt).toISOString(); input.endsAt = new Date(input.endsAt).toISOString();
  showResult(await api("/admin/lesson-slots", "POST", input));
  await loadSlots(); notice("Lesson published.");
});
const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(10, 0, 0, 0);
function localInput(date) { return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16); }
element("slot-form").elements.startsAt.value = localInput(tomorrow);
element("slot-form").elements.endsAt.value = localInput(new Date(tomorrow.getTime() + 3600000));
void loadSlots().catch((error) => notice(error.message, true));
