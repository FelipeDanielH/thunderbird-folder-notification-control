"use strict";

(() => {
  const accountsContainer = document.getElementById("accounts-container");
  const selectedSummary = document.getElementById("selected-summary");
  const selectedCount = document.getElementById("selected-count");
  const form = document.getElementById("selection-form");
  const saveButton = document.getElementById("save-button");
  const discardButton = document.getElementById("discard-button");
  const statusNode = document.getElementById("status");

  let accounts = [];
  let folderIndex = new Map();
  let savedSelected = new Set();
  let draftSelected = new Set();
  let busy = false;

  function normalizeUris(uris) {
    if (!Array.isArray(uris)) {
      return [];
    }
    return Array.from(
      new Set(uris.filter(uri => typeof uri === "string" && uri.length > 0))
    ).sort();
  }

  function sameSelection(left, right) {
    if (left.size !== right.size) {
      return false;
    }
    for (const uri of left) {
      if (!right.has(uri)) {
        return false;
      }
    }
    return true;
  }

  function setStatus(message, isError = false) {
    statusNode.textContent = message;
    statusNode.classList.toggle("error", isError);
  }

  function accountDisplay(account) {
    if (!account.identity || account.identity === account.name) {
      return account.name;
    }
    return `${account.name} (${account.identity})`;
  }

  function folderDisplay(uri) {
    const entry = folderIndex.get(uri);
    if (!entry) {
      return uri;
    }
    const parts = [accountDisplay(entry.account)];
    if (entry.folder.path && entry.folder.path !== "/") {
      parts.push(entry.folder.path);
    } else {
      parts.push(entry.folder.name);
    }
    return parts.join(" — ");
  }

  function updateSelectionViews() {
    const selectedUris = Array.from(draftSelected).sort();
    selectedCount.textContent = `(${selectedUris.length})`;
    selectedSummary.replaceChildren();

    if (selectedUris.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent =
        "Ninguna carpeta seleccionada. El contador, los avisos y los sonidos nativos permanecerán inactivos.";
      selectedSummary.append(empty);
    } else {
      const list = document.createElement("ul");
      for (const uri of selectedUris) {
        const item = document.createElement("li");
        item.textContent = folderDisplay(uri);
        list.append(item);
      }
      selectedSummary.append(list);
    }

    const dirty = !sameSelection(draftSelected, savedSelected);
    saveButton.disabled = busy || !dirty;
    discardButton.disabled = busy || !dirty;
  }

  function renderAccounts() {
    accountsContainer.replaceChildren();
    if (accounts.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent =
        "No se encontraron cuentas de correo con carpetas compatibles.";
      accountsContainer.append(empty);
      return;
    }

    for (const account of accounts) {
      const section = document.createElement("section");
      section.className = "account";

      const title = document.createElement("h2");
      title.className = "account-title";
      title.textContent = account.name;
      section.append(title);

      const metaParts = [];
      if (account.identity) {
        metaParts.push(account.identity);
      }
      if (account.type) {
        metaParts.push(account.type.toUpperCase());
      }
      if (account.hostname) {
        metaParts.push(account.hostname);
      }
      const meta = document.createElement("p");
      meta.className = "account-meta";
      meta.textContent = metaParts.join(" · ") || "Cuenta de correo";
      section.append(meta);

      const list = document.createElement("ul");
      list.className = "folder-list";
      for (const folder of account.folders) {
        const item = document.createElement("li");
        const label = document.createElement("label");
        label.className = "folder-label";
        label.style.setProperty("--depth", String(Math.max(0, folder.depth || 0)));
        label.title = folder.path;

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.value = folder.uri;
        checkbox.checked = draftSelected.has(folder.uri);
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) {
            draftSelected.add(folder.uri);
          } else {
            draftSelected.delete(folder.uri);
          }
          setStatus(
            sameSelection(draftSelected, savedSelected)
              ? ""
              : "Cambios sin guardar."
          );
          updateSelectionViews();
        });
        label.append(checkbox);

        const name = document.createElement("span");
        name.className = "folder-name";
        name.textContent = folder.name;
        label.append(name);

        if (folder.path && folder.path !== `/${folder.name}`) {
          const path = document.createElement("span");
          path.className = "folder-path";
          path.textContent = folder.path;
          label.append(path);
        }

        item.append(label);
        list.append(item);
      }
      section.append(list);
      accountsContainer.append(section);
    }
  }

  function applyState(state) {
    accounts = Array.isArray(state.accounts) ? state.accounts : [];
    folderIndex = new Map();
    for (const account of accounts) {
      for (const folder of account.folders || []) {
        folderIndex.set(folder.uri, { account, folder });
      }
    }
    savedSelected = new Set(normalizeUris(state.selected));
    draftSelected = new Set(savedSelected);
    renderAccounts();
    updateSelectionViews();
  }

  async function loadState(successMessage = "") {
    busy = true;
    updateSelectionViews();
    try {
      if (
        typeof browser === "undefined" ||
        !browser.folderNotificationControl ||
        typeof browser.folderNotificationControl.getState !== "function"
      ) {
        throw new Error("API no disponible");
      }
      const state = await browser.folderNotificationControl.getState();
      applyState(state);
      setStatus(successMessage);
    } catch (error) {
      accountsContainer.replaceChildren();
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No se pudo cargar la lista de carpetas.";
      accountsContainer.append(empty);
      saveButton.disabled = true;
      discardButton.disabled = true;
      setStatus(
        `No se pudo cargar la configuración: ${error?.message || error}`,
        true
      );
    } finally {
      busy = false;
      updateSelectionViews();
    }
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) {
      return;
    }
    busy = true;
    updateSelectionViews();
    setStatus("Guardando…");
    try {
      const state = await browser.folderNotificationControl.setSelectedFolders(
        Array.from(draftSelected).sort()
      );
      busy = false;
      applyState(state);
      setStatus("Selección guardada.");
    } catch (error) {
      setStatus(
        `No se pudo guardar la selección: ${error?.message || error}`,
        true
      );
    } finally {
      busy = false;
      updateSelectionViews();
    }
  });

  discardButton.addEventListener("click", () => {
    if (busy) {
      return;
    }
    loadState("Cambios descartados.");
  });

  document.addEventListener("DOMContentLoaded", () => {
    loadState();
  });

  if (document.readyState !== "loading") {
    loadState();
  }
})();
