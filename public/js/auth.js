(() => {
  "use strict";

  const { apiFetch, saveAuth, verifySession, toast } = window.MeetSphere;

  const tabLogin = document.getElementById("tabLogin");
  const tabRegister = document.getElementById("tabRegister");
  const loginForm = document.getElementById("loginForm");
  const registerForm = document.getElementById("registerForm");
  const authAlert = document.getElementById("authAlert");
  const loginSubmit = document.getElementById("loginSubmit");
  const registerSubmit = document.getElementById("registerSubmit");

  const params = new URLSearchParams(window.location.search);
  const targetCode = (params.get("code") || "").trim().toUpperCase();
  const redirectPath =
    params.get("redirect") ||
    (targetCode ? `meeting.html?code=${encodeURIComponent(targetCode)}` : "dashboard.html");

  const guestShortcut = document.getElementById("guestJoinShortcut");
  if (guestShortcut && targetCode) {
    guestShortcut.href = `meeting.html?code=${encodeURIComponent(targetCode)}`;
  }

  function showAlert(text, type = "error") {
    if (!text) {
      authAlert.className = "auth-alert hidden";
      authAlert.textContent = "";
      return;
    }
    authAlert.textContent = text;
    authAlert.className = `auth-alert ${type}`;
  }

  function switchMode(mode) {
    const isRegister = mode === "register";
    tabLogin.classList.toggle("active", !isRegister);
    tabLogin.setAttribute("aria-selected", String(!isRegister));
    tabRegister.classList.toggle("active", isRegister);
    tabRegister.setAttribute("aria-selected", String(isRegister));

    loginForm.classList.toggle("hidden", isRegister);
    registerForm.classList.toggle("hidden", !isRegister);
    document.title = isRegister ? "Create Account — MeetSphere" : "Sign In — MeetSphere";
    showAlert("");
  }

  tabLogin.addEventListener("click", () => switchMode("login"));
  tabRegister.addEventListener("click", () => switchMode("register"));

  if (params.get("mode") === "register") {
    switchMode("register");
  }

  verifySession().then((session) => {
    if (session) {
      window.location.replace(redirectPath);
    }
  });

  document.querySelectorAll("[data-toggle-pw]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = document.getElementById(btn.dataset.togglePw);
      if (!input) return;
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      btn.setAttribute("aria-label", showing ? "Show password" : "Hide password");
    });
  });

  const regPw = document.getElementById("registerPassword");
  const pwBars = [1, 2, 3, 4].map((n) => document.getElementById(`pwBar${n}`));
  const pwHint = document.getElementById("pwHint");

  if (regPw) {
    regPw.addEventListener("input", () => {
      const val = regPw.value;
      let score = 0;
      if (val.length >= 8) score++;
      if (/[A-Z]/.test(val) && /[a-z]/.test(val)) score++;
      if (/\d/.test(val)) score++;
      if (/[^A-Za-z0-9]/.test(val) || val.length >= 12) score++;

      const colors = ["var(--danger)", "var(--warning)", "var(--accent-cyan)", "var(--success)"];
      const labels = [
        "Too short — minimum 8 characters required.",
        "Fair — add uppercase, numbers, or symbols.",
        "Good password strength.",
        "Strong password."
      ];

      pwBars.forEach((bar, index) => {
        bar.style.background = index < score ? colors[Math.max(0, score - 1)] : "var(--glass-border)";
      });
      pwHint.textContent = val.length ? labels[Math.max(0, score - 1)] : "Use at least 8 characters with letters & numbers.";
    });
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = document.getElementById("loginEmail").value.trim();
    const password = document.getElementById("loginPassword").value;

    if (!email || !password) {
      showAlert("Please enter both your email address and password.");
      return;
    }

    loginSubmit.disabled = true;
    loginSubmit.textContent = "Signing in...";
    showAlert("");

    try {
      const response = await apiFetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password })
      });

      const data = await response.json();
      if (!response.ok || !data.success) {
        throw new Error(data.message || "Invalid email or password.");
      }

      saveAuth(data.token, data.user);
      showAlert("Signed in! Redirecting to your workspace...", "success");
      toast(`Welcome back, ${data.user?.name || "Member"}!`, "success");

      setTimeout(() => {
        window.location.href = redirectPath;
      }, 350);
    } catch (error) {
      showAlert(error.message || "Unable to sign in. Make sure the MeetSphere server is running.");
      loginSubmit.disabled = false;
      loginSubmit.textContent = "Sign In to Workspace";
    }
  });

  registerForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = document.getElementById("registerName").value.trim();
    const email = document.getElementById("registerEmail").value.trim();
    const password = document.getElementById("registerPassword").value;

    if (!name || !email || !password) {
      showAlert("Name, email address, and password are all required.");
      return;
    }
    if (password.length < 8) {
      showAlert("Password must be at least 8 characters long.");
      return;
    }

    registerSubmit.disabled = true;
    registerSubmit.textContent = "Creating account...";
    showAlert("");

    try {
      const response = await apiFetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, password })
      });

      const data = await response.json();
      if (!response.ok || !data.success) {
        throw new Error(data.message || "Registration failed.");
      }

      if (data.token && data.user) {
        saveAuth(data.token, data.user);
        showAlert("Account created! Opening your workspace...", "success");
        toast(`Welcome to MeetSphere, ${data.user.name}!`, "success");
        setTimeout(() => {
          window.location.href = redirectPath;
        }, 400);
        return;
      }

      registerForm.reset();
      switchMode("login");
      document.getElementById("loginEmail").value = email;
      showAlert("Account created successfully! Please sign in.", "success");
    } catch (error) {
      showAlert(error.message || "Unable to register account.");
    } finally {
      registerSubmit.disabled = false;
      registerSubmit.textContent = "Create Free Account";
    }
  });
})();
