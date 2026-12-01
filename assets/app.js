const publishableKey = window.MAXWELL_SUPABASE_PUBLISHABLE_KEY;
const apikeyOnlyFetch = (input, init = {}) => {
  const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  if (headers.get("Authorization") === `Bearer ${publishableKey}`) headers.delete("Authorization");
  return fetch(input, { ...init, headers });
};
const sbClient = window.supabase.createClient(
  window.MAXWELL_SUPABASE_URL,
  publishableKey,
  { global: { fetch: apikeyOnlyFetch } },
);

const PHOTO_BUCKET = "maxwell-application-photos";
let role = "applicant";
let mode = "create";
let currentSession = null;
let currentProfile = null;
let currentUserIsMaxwell = false;
let photoPreviewUrls = [];
let chatChannels = [];
let chatRefreshTimer = null;

function aliasEmail(alias) {
  return `${alias.trim().toLowerCase()}@accounts.maxwell.invalid`;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function toast(message) {
  const item = document.getElementById("toast");
  item.textContent = message;
  item.classList.add("show");
  setTimeout(() => item.classList.remove("show"), 3000);
}

async function readableError(error) {
  try {
    const response = error?.context;
    if (response && typeof response.json === "function") {
      const body = await response.json();
      if (body?.error) return body.error;
      if (body?.message) return body.message;
    }
  } catch { /* Fall back to the SDK error message. */ }
  return error?.message || "Something went wrong. Please try again.";
}

function openAuth(selectedRole = "applicant") {
  role = selectedRole;
  mode = "create";
  paintAuth();
  document.getElementById("authOverlay").classList.add("show");
  document.body.style.overflow = "hidden";
}

function closeAuth() {
  document.getElementById("authOverlay").classList.remove("show");
  document.body.style.overflow = "";
}

function setMode(nextMode) {
  mode = nextMode;
  paintAuth();
}

function paintAuth() {
  document.getElementById("tabCreate").classList.toggle("active", mode === "create");
  document.getElementById("tabLogin").classList.toggle("active", mode === "login");
  document.getElementById("repeatField").classList.toggle("hidden", mode === "login");
  document.getElementById("adminSetupField").classList.toggle("hidden", role !== "maxwell" || mode !== "create");
  document.getElementById("authTitle").textContent = role === "maxwell"
    ? (mode === "create" ? "Set up Maxwell’s account" : "Maxwell sign in")
    : (mode === "create" ? "Your application starts here." : "Good to have you back.");
  document.getElementById("authDesc").textContent = role === "maxwell" && mode === "create"
    ? "Create Maxwell’s alias and passphrase. Enter the one-time setup code too."
    : mode === "create"
      ? "Pick an alias and passphrase. No email or real name required."
      : "Use the alias and passphrase you created for this site.";
  document.getElementById("authSubmit").innerHTML = (mode === "create" ? "Create private account" : "Sign in") + ' <span class="arrow">→</span>';
  document.getElementById("generated").style.display = "none";
  document.getElementById("authForm").reset();
}

function showHome() {
  document.getElementById("home").classList.remove("hidden");
  document.getElementById("dashboard").classList.add("hidden");
}

function signout() {
  cleanupChatChannels();
  sbClient.auth.signOut().then(() => {
    currentSession = null;
    currentProfile = null;
    currentUserIsMaxwell = false;
    showHome();
  });
}

async function loadPhotoUrls(paths = []) {
  const results = await Promise.all(paths.map(async (path) => {
    const { data, error } = await sbClient.storage.from(PHOTO_BUCKET).createSignedUrl(path, 1800);
    return error ? null : data?.signedUrl;
  }));
  return results.filter(Boolean);
}

function renderPhotos(urls = []) {
  if (!urls.length) return "";
  return `<div class="application-photos">${urls.map((url, i) => `<a href="${url}" target="_blank" rel="noopener noreferrer"><img src="${url}" alt="Applicant photo ${i + 1}" loading="lazy"/></a>`).join("")}</div>`;
}

async function render() {
  const home = document.getElementById("home");
  const dashboard = document.getElementById("dashboard");
  const { data: { session }, error: sessionError } = await sbClient.auth.getSession();
  if (sessionError || !session) {
    currentSession = null;
    currentProfile = null;
    showHome();
    return;
  }

  currentSession = session;
  const userId = session.user.id;
  const [{ data: profile, error: profileError }, { data: adminRow, error: adminError }] = await Promise.all([
    sbClient.from("maxwell_profiles").select("id,alias").eq("id", userId).maybeSingle(),
    sbClient.from("maxwell_admins").select("user_id").eq("user_id", userId).maybeSingle(),
  ]);
  if (profileError || adminError || !profile) {
    await sbClient.auth.signOut();
    currentSession = null;
    showHome();
    toast("Could not load that account. Please sign in again.");
    return;
  }

  const isMaxwell = Boolean(adminRow);
  currentProfile = { id: userId, alias: profile.alias };
  currentUserIsMaxwell = isMaxwell;
  const { data: rows, error: appsError } = await sbClient
    .from("applications")
    .select("id,applicant_id,alias,why,joy,date_idea,green_flag,photo_paths,status,created_at")
    .order("created_at", { ascending: false });
  if (appsError) {
    home.classList.add("hidden");
    dashboard.classList.remove("hidden");
    dashboard.innerHTML = '<section class="panel"><h3>Could not load applications</h3><p class="sub">Please refresh and try again.</p></section>';
    toast("Supabase could not load the applications.");
    return;
  }

  const apps = await Promise.all((rows || []).map(async (app) => ({
    ...app,
    photo_urls: await loadPhotoUrls(app.photo_paths || []),
  })));
  home.classList.add("hidden");
  dashboard.classList.remove("hidden");
  const visibleApps = isMaxwell ? apps : apps.filter((app) => app.applicant_id === userId);
  dashboard.innerHTML = isMaxwell
    ? renderMaxwell(currentProfile, visibleApps)
    : renderApplicant(currentProfile, visibleApps);
  setupChat(visibleApps);
}

function chatMarkup(applicationId, alias) {
  return `<section class="chat-panel" data-app-alias="${escapeHtml(alias)}" aria-label="Conversation with ${currentUserIsMaxwell ? "applicant" : "Maxwell"}"><div class="chat-heading"><div><h4>${currentUserIsMaxwell ? "Conversation" : "Chat with Maxwell"}</h4><p>Private messages about this application</p></div><div class="chat-actions"><span class="chat-lock">Private</span>${currentUserIsMaxwell ? `<button class="chat-clear" type="button" onclick="clearChat('${applicationId}')">Clear chat</button>` : ""}</div></div><div class="chat-messages" id="chat-messages-${applicationId}" aria-live="polite"><p class="chat-loading">Loading conversation…</p></div><form class="chat-compose" onsubmit="sendChatMessage(event,'${applicationId}')"><textarea name="message" required maxlength="2000" rows="2" placeholder="Write a message…" aria-label="Write a message"></textarea><button class="btn" type="submit">Send <span class="arrow">↗</span></button></form></section>`;
}

function cleanupChatChannels() {
  if (chatRefreshTimer) window.clearInterval(chatRefreshTimer);
  chatRefreshTimer = null;
  chatChannels.forEach((channel) => sbClient.removeChannel(channel));
  chatChannels = [];
}

function setupChat(apps) {
  cleanupChatChannels();
  apps.forEach((app) => {
    loadChatMessages(app);
    const channel = sbClient
      .channel(`maxwell-chat-${app.id}`)
      .on("postgres_changes", {
        event: "INSERT",
        schema: "public",
        table: "maxwell_messages",
        filter: `application_id=eq.${app.id}`,
      }, () => loadChatMessages(app));
    channel.subscribe();
    chatChannels.push(channel);
  });
  if (apps.length) {
    chatRefreshTimer = window.setInterval(() => apps.forEach((app) => loadChatMessages(app)), 6000);
  }
}

async function loadChatMessages(app) {
  const target = document.getElementById(`chat-messages-${app.id}`);
  if (!target) return;
  const nearBottom = !target.dataset.loaded || target.scrollHeight - target.scrollTop - target.clientHeight < 80;
  const { data, error } = await sbClient.from("maxwell_messages")
    .select("id,sender_id,body,created_at")
    .eq("application_id", app.id)
    .order("created_at", { ascending: true });
  if (error) {
    target.innerHTML = '<p class="chat-loading">Could not load messages. Refresh and try again.</p>';
    return;
  }
  target.innerHTML = data.length ? data.map((message) => {
    const mine = message.sender_id === currentProfile?.id;
    const sender = mine ? "You" : (currentUserIsMaxwell ? app.alias : "Maxwell");
    return `<article class="chat-message${mine ? " mine" : ""}"><div class="chat-meta">${escapeHtml(sender)} · ${new Date(message.created_at).toLocaleString()}</div><p>${escapeHtml(message.body)}</p></article>`;
  }).join("") : '<p class="chat-loading">No messages yet. Say hello when you’re ready.</p>';
  target.dataset.loaded = "true";
  if (nearBottom) target.scrollTop = target.scrollHeight;
}

async function sendChatMessage(event, applicationId) {
  event.preventDefault();
  const form = event.currentTarget;
  const input = form.elements.message;
  const body = input.value.trim();
  if (!body || body.length > 2000 || !currentSession) return;
  const button = form.querySelector("button");
  button.disabled = true;
  const { error } = await sbClient.from("maxwell_messages").insert({
    application_id: applicationId,
    sender_id: currentSession.user.id,
    body,
  });
  button.disabled = false;
  if (error) return toast(await readableError(error));
  input.value = "";
  const alias = form.closest(".chat-panel").dataset.appAlias;
  const app = { id: applicationId, alias };
  await loadChatMessages(app);
}

async function clearChat(applicationId) {
  if (!currentUserIsMaxwell) return;
  const confirmed = window.confirm("Clear this chat for both people? All messages in this conversation will be deleted.");
  if (!confirmed) return;
  const { error } = await sbClient.from("maxwell_messages").delete().eq("application_id", applicationId);
  if (error) return toast(await readableError(error));
  const alias = document.querySelector(`#chat-messages-${applicationId}`)?.closest(".chat-panel")?.dataset.appAlias || "Applicant";
  await loadChatMessages({ id: applicationId, alias });
  toast("Chat cleared for both people.");
}

function renderApplicant(profile, apps) {
  return `<header class="topbar" style="margin:-45px -28px 34px;padding:0 max(5vw,28px)"><a class="brand" href="#" onclick="signout();return false"><span class="brand-name">Maxwell</span></a><div class="top-right"><span class="badge">Applicant space</span><button class="link-btn" onclick="signout()">Sign out</button></div></header><div class="dash-head"><div><div class="eyebrow">Your little corner</div><h1>Make yourself known.</h1><p class="sub">A thoughtful answer goes a long way.</p></div></div><section class="panel welcome"><div><h3>Welcome, ${escapeHtml(profile.alias)}.</h3><p>Your alias is the only name attached to your application.<br>Share only what you’re comfortable having Maxwell read.</p></div><span class="id-pill">Private alias · ${escapeHtml(profile.alias)}</span></section><section class="panel"><h3>Your application</h3><p class="sub">A few prompts to make this more fun than filling out a form.</p>${apps.length ? apps.map((app) => `<div class="app-row"><div><b>Application sent</b><p>${new Date(app.created_at).toLocaleDateString()} · ${escapeHtml(app.why.slice(0,110))}${app.why.length > 110 ? "…" : ""}</p></div><span class="status">${escapeHtml(app.status)}</span></div>${renderPhotos(app.photo_urls)}${chatMarkup(app.id, app.alias)}`).join("") : `<form id="applicationForm" onsubmit="submitApplication(event)"><div class="form-grid"><div class="field full"><label for="why">Why do you think you’d be good for Maxwell?</label><textarea id="why" required maxlength="1200" placeholder="Start with what you’d want him to know…"></textarea><div class="hint">A few sentences is plenty. Be sincere, be specific, be you.</div></div><div class="field"><label for="joy">What’s a small thing that makes you happy?</label><input id="joy" maxlength="120" placeholder="A long walk, an excellent noodle…"/></div><div class="field"><label for="dateIdea">Your ideal first date?</label><input id="dateIdea" maxlength="120" placeholder="Something you’d both enjoy…"/></div><div class="field full"><label for="greenFlag">A green flag you bring to a relationship</label><textarea id="greenFlag" maxlength="400" placeholder="The little things count."></textarea></div><div class="field full upload-field"><label for="photos">Share a photo with Maxwell <span class="optional">Optional · up to 3</span></label><input id="photos" type="file" accept="image/jpeg,image/png,image/webp" multiple onchange="previewApplicationPhotos(event)"/><div class="hint">Choose up to 3 JPG, PNG, or WebP images. Photos are resized for this prototype.</div><div id="photoPreview" class="photo-preview"></div></div></div><label class="checkbox"><input id="adult" type="checkbox" required/><span>I’m 18 or older, and I’m comfortable sharing this with Maxwell.</span></label><button class="btn submit" type="submit">Send your application <span class="arrow">↗</span></button></form>`}</section><p class="tiny" style="text-align:center;line-height:1.6">Your application and photos are stored in Maxwell’s Supabase project.<br>Only you and Maxwell can view them.</p>`;
}

function renderMaxwell(profile, apps) {
  return `<header class="topbar" style="margin:-45px -28px 34px;padding:0 max(5vw,28px)"><a class="brand" href="#" onclick="signout();return false"><span class="brand-name">Maxwell</span></a><div class="top-right"><span class="badge">Maxwell’s inbox</span><button class="link-btn" onclick="signout()">Sign out</button></div></header><div class="dash-head"><div><div class="eyebrow">Your inbox, without the noise</div><h1>Well, look who’s interested.</h1><p class="sub">Read at your own pace. Good things aren’t rushed.</p></div><span class="id-pill">${apps.length} ${apps.length === 1 ? "application" : "applications"}</span></div><section class="panel"><h3>Applications</h3><p class="sub">Each person chose a private alias to introduce themselves.</p>${apps.length ? apps.map((app) => `<article class="panel" style="margin:14px 0;padding:21px;background:#fcfbf7"><div class="app-row" style="border:0;padding:0 0 12px"><div><b>${escapeHtml(app.alias)}</b><p>Sent ${new Date(app.created_at).toLocaleDateString()}</p></div><span class="status">${escapeHtml(app.status)}</span></div><div style="font:500 20px/1.4 var(--serif);margin:8px 0 14px">“${escapeHtml(app.why)}”</div>${renderPhotos(app.photo_urls)}${app.joy ? `<p style="font-size:12px;color:#66716a"><b>A little joy:</b> ${escapeHtml(app.joy)}</p>` : ""}${app.date_idea ? `<p style="font-size:12px;color:#66716a"><b>First date idea:</b> ${escapeHtml(app.date_idea)}</p>` : ""}${app.green_flag ? `<p style="font-size:12px;color:#66716a"><b>Green flag:</b> ${escapeHtml(app.green_flag)}</p>` : ""}<div style="display:flex;gap:8px;margin-top:15px"><button class="link-btn" onclick="setStatus('${app.id}','Let’s talk')">♡ Invite to talk</button><button class="link-btn" style="color:#89918c" onclick="setStatus('${app.id}','Not a match')">Not a match</button></div>${chatMarkup(app.id, app.alias)}</article>`).join("") : `<div class="empty"><strong>Quiet inbox. For now.</strong>Applications will show up here when someone sends one.<br>Good things take the time they take.</div>`}</section><p class="tiny" style="text-align:center;line-height:1.6">Applications and photos are stored in Maxwell’s private Supabase project.</p>`;
}

function previewApplicationPhotos(event) {
  const input = event.target;
  const files = Array.from(input.files || []);
  photoPreviewUrls.forEach((url) => URL.revokeObjectURL(url));
  photoPreviewUrls = [];
  if (files.length > 3) {
    input.value = "";
    document.getElementById("photoPreview").innerHTML = "";
    return toast("Choose up to 3 photos.");
  }
  if (files.some((file) => !["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 8 * 1024 * 1024)) {
    input.value = "";
    document.getElementById("photoPreview").innerHTML = "";
    return toast("Use JPG, PNG, or WebP images under 8 MB each.");
  }
  document.getElementById("photoPreview").innerHTML = files.map((file, index) => {
    const url = URL.createObjectURL(file);
    photoPreviewUrls.push(url);
    return `<img src="${url}" alt="Selected photo ${index + 1}"/>`;
  }).join("");
}

function compressPhoto(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      try {
        const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(image.naturalWidth * scale);
        canvas.height = Math.round(image.naturalHeight * scale);
        const context = canvas.getContext("2d");
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => {
          URL.revokeObjectURL(url);
          if (!blob) return reject(new Error("Photo could not be resized."));
          resolve(blob);
        }, "image/jpeg", 0.8);
      } catch (error) {
        URL.revokeObjectURL(url);
        reject(error);
      }
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Photo could not be opened."));
    };
    image.src = url;
  });
}

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = Math.random() * 16 | 0;
    return (char === "x" ? random : (random & 3 | 8)).toString(16);
  });
}

async function submitApplication(event) {
  event.preventDefault();
  if (!currentSession || !currentProfile) return toast("Please sign in again.");
  const form = event.currentTarget;
  const submit = form.querySelector('[type="submit"]');
  const files = Array.from(document.getElementById("photos").files || []);
  if (files.length > 3) return toast("Choose up to 3 photos.");
  submit.disabled = true;
  submit.textContent = files.length ? "Preparing photos…" : "Sending application…";
  const applicationId = newId();
  const uploadedPaths = [];
  try {
    for (let index = 0; index < files.length; index += 1) {
      const blob = await compressPhoto(files[index]);
      const path = `${currentSession.user.id}/${applicationId}/${index + 1}.jpg`;
      const { error } = await sbClient.storage.from(PHOTO_BUCKET).upload(path, blob, {
        contentType: "image/jpeg",
        cacheControl: "3600",
        upsert: false,
      });
      if (error) throw error;
      uploadedPaths.push(path);
    }

    const { error: insertError } = await sbClient.from("applications").insert({
      id: applicationId,
      applicant_id: currentSession.user.id,
      alias: currentProfile.alias,
      why: document.getElementById("why").value,
      joy: document.getElementById("joy").value,
      date_idea: document.getElementById("dateIdea").value,
      green_flag: document.getElementById("greenFlag").value,
      photo_paths: uploadedPaths,
    });
    if (insertError) throw insertError;
    await render();
    toast("Application sent. Fingers crossed.");
  } catch (error) {
    if (uploadedPaths.length) await sbClient.storage.from(PHOTO_BUCKET).remove(uploadedPaths);
    submit.disabled = false;
    submit.innerHTML = 'Send your application <span class="arrow">↗</span>';
    toast(await readableError(error));
  }
}

async function setStatus(applicationId, status) {
  if (!["Let’s talk", "Not a match"].includes(status)) return;
  const { error } = await sbClient.from("applications").update({ status }).eq("id", applicationId);
  if (error) return toast(await readableError(error));
  await render();
  toast(status === "Let’s talk" ? "Marked to invite for a chat." : "Application updated.");
}

document.getElementById("authForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const alias = document.getElementById("alias").value.trim().toLowerCase();
  const password = document.getElementById("pass").value;
  const submit = document.getElementById("authSubmit");
  if (!/^[a-z0-9_-]{3,24}$/.test(alias)) return toast("Use 3–24 letters, numbers, underscores, or hyphens for your alias.");
  if (mode === "create" && password !== document.getElementById("pass2").value) return toast("Those passphrases don’t match yet.");

  submit.disabled = true;
  submit.textContent = mode === "create" ? "Creating account…" : "Signing in…";
  try {
    if (mode === "create") {
      const { error } = await sbClient.functions.invoke("maxwell-register", {
        body: {
          alias,
          password,
          role,
          setupCode: role === "maxwell" ? document.getElementById("adminSetupCode").value.trim() : undefined,
        },
      });
      if (error) throw new Error(await readableError(error));
    }

    const { error: loginError } = await sbClient.auth.signInWithPassword({ email: aliasEmail(alias), password });
    if (loginError) throw loginError;
    if (role === "maxwell") {
      const { data: adminRow, error: adminError } = await sbClient
        .from("maxwell_admins").select("user_id").eq("user_id", (await sbClient.auth.getUser()).data.user.id).maybeSingle();
      if (adminError || !adminRow) {
        await sbClient.auth.signOut();
        throw new Error("That alias is not Maxwell’s admin account.");
      }
    }
    closeAuth();
    await render();
  } catch (error) {
    submit.disabled = false;
    paintAuth();
    toast(await readableError(error));
  }
});

const adminPath = location.pathname.replace(/\/+$/, "") === "/admin"
  || new URLSearchParams(location.search).get("admin") === "1";
if (adminPath) {
  role = "maxwell";
  mode = "login";
  document.getElementById("home").classList.add("hidden");
  document.getElementById("dashboard").classList.add("hidden");
  paintAuth();
  document.getElementById("authOverlay").classList.add("show");
  document.body.style.overflow = "hidden";
} else {
  render();
}

const siteLoader = document.getElementById("siteLoader");
const loaderStarted = performance.now();
const revealSite = () => setTimeout(
  () => siteLoader.classList.add("site-loader-hidden"),
  Math.max(0, 4800 - (performance.now() - loaderStarted)),
);
if (document.readyState === "complete") revealSite();
else window.addEventListener("load", revealSite, { once: true });
