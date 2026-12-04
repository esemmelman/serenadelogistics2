const form = document.querySelector("#unlock-form");
const passcodeInput = document.querySelector("#passcode");
const status = document.querySelector("#unlock-status");
const retry = document.querySelector("#unlock-retry");
const openButton = form.querySelector("button");
const rpcBase = "https://fgomaujsdblpzxhnnqrg.supabase.co/rest/v1/rpc/";
const publishableKey = "sb_publishable_JOUqLZDnfGu_yCa6k6FVDQ_AYwpr72i";
const storageKey = "serenade-browser-token";

function rememberedToken() {
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function rememberToken(token) {
  try {
    if (token) localStorage.setItem(storageKey, token);
    else localStorage.removeItem(storageKey);
  } catch {
    // The map still works in browsers that block local storage.
  }
}

async function requestMap(operation, credentials) {
  const response = await fetch(rpcBase + operation, {
    method: "POST",
    headers: { apikey: publishableKey, "Content-Type": "application/json" },
    body: JSON.stringify(credentials),
    cache: "no-store",
    credentials: "omit"
  });
  if (!response.ok) throw new Error("Map service unavailable");
  return response.json();
}

function openMap(data, token) {
  document.querySelector("#map-content").hidden = false;
  const addVolunteers = renderMap(data.stops, data.driveTimes);
  document.querySelector("#unlock").hidden = true;
  document.querySelector("#stops-panel .reset").focus();
  if (addVolunteers) loadVolunteers(token, addVolunteers);
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  openButton.disabled = true;
  status.textContent = "Checking passcode…";
  try {
    const result = await requestMap("unlock_serenade_map", { passcode: passcodeInput.value });
    if (result.status !== "ok") {
      status.textContent = result.status === "limited"
        ? "Too many attempts. Try again in five minutes."
        : "That passcode is incorrect.";
      passcodeInput.select();
      return;
    }
    passcodeInput.value = "";
    if (result.token) rememberToken(result.token);
    openMap(result.data, result.token);
  } catch {
    document.querySelector("#map-content").hidden = true;
    status.textContent = "The map could not load. Try again.";
  } finally {
    openButton.disabled = false;
  }
});

async function restoreMap() {
  const token = rememberedToken();
  if (!token) return;

  form.hidden = true;
  status.textContent = "Opening the map…";
  try {
    const result = await requestMap("resume_serenade_map", { browser_token: token });
    if (result.status === "ok") {
      openMap(result.data, token);
      return;
    }
    rememberToken(null);
    form.hidden = false;
    status.textContent = "";
  } catch {
    document.querySelector("#map-content").hidden = true;
    status.textContent = "The map could not load.";
    retry.hidden = false;
  }
}

retry.addEventListener("click", () => location.reload());


async function loadVolunteers(token, addVolunteers) {
  const hint = document.querySelector("#stops-panel .map-status");
  hint.textContent = "Loading volunteer locations…";
  let result;
  try {
    result = await requestMap("serenade_volunteer_locations", { browser_token: token });
    if (result.status !== "ok") throw new Error("Volunteer map unavailable");
  } catch {
    hint.textContent = "Volunteer locations could not load.";
    return;
  }

  const mapped = result.volunteers.length;
  hint.textContent = mapped === result.total
    ? `${mapped} of ${result.total} volunteers mapped`
    : `${mapped} of ${result.total} volunteers mapped · ${result.total - mapped} awaiting a verified location`;
  addVolunteers(result.volunteers);
}

function renderMap(stops, driveTimes) {
  const panel = document.querySelector("#stops-panel");
  const hint = panel.querySelector(".map-status");
  const reset = panel.querySelector(".reset");
  if (!window.L) {
    hint.textContent = "The street map could not load.";
    return;
  }

  const map = L.map(panel.querySelector(".map"), {
    zoomSnap: 0.25, maxZoom: 19, scrollWheelZoom: false
  }).setView([33.7, -117.9], 10);
  const volunteerPane = map.createPane("volunteerMarkers");
  volunteerPane.style.zIndex = "610";
  try {
    L.maplibreGL({ style: new URL("./basemap-with-cities.json", document.baseURI).href }).addTo(map);
    map.attributionControl.addAttribution(
      '<a href="https://openfreemap.org/">OpenFreeMap</a> · <a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>'
    );
  } catch {
    hint.textContent += (hint.textContent ? " · " : "") + "Street layer unavailable";
  }

  map.attributionControl.addAttribution(
    '<a href="https://routing.openstreetmap.de/about.html">OSRM routing</a> · <a href="https://www.openstreetmap.org/fixthemap">Fix the map</a>'
  );

  const pinColors = [
    "#1966a6", "#a34224", "#08745f", "#753daf", "#a53064", "#576c19",
    "#4051a5", "#9a5b00", "#09718a", "#9b3037", "#536578", "#703d26"
  ];
  let previous = null;
  let nextRouteRequest = 0;
  const routeMinutes = new Map();

  async function estimateDrive(from, to, isCurrent) {
    const savedMinutes = !from.isVolunteer && !to.isVolunteer
      ? driveTimes?.[from.index]?.[to.index]
      : null;
    if (savedMinutes != null) return savedMinutes;
    if (from.lat === to.lat && from.lon === to.lon) return 0;

    const waypoint = point => [point.lon.toFixed(3), point.lat.toFixed(3)].join(",");
    const route = [waypoint(from), waypoint(to)].join(";");
    while (Date.now() < nextRouteRequest && isCurrent()) {
      await new Promise(resolve => setTimeout(resolve, nextRouteRequest - Date.now()));
    }
    if (!isCurrent()) return null;
    if (routeMinutes.has(route)) return routeMinutes.get(route);
    nextRouteRequest = Date.now() + 1000;
    const response = await fetch(
      "https://routing.openstreetmap.de/routed-car/route/v1/driving/" + route + "?overview=false",
      { credentials: "omit", signal: AbortSignal.timeout(8000) }
    );
    if (!response.ok) throw new Error("Routing service unavailable");
    const result = await response.json();
    const seconds = result.routes?.[0]?.duration;
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error("No driving route");
    const minutes = Math.max(1, Math.round(seconds / 60));
    routeMinutes.set(route, minutes);
    return minutes;
  }
  const bounds = L.latLngBounds([]);
  const stopRadii = new Map();
  const canvas = document.createElement("canvas").getContext("2d");
  function measureLabel(name, fontSize = 12) {
    if (!canvas) return name.length * fontSize * 0.67;
    canvas.font = "700 " + fontSize + "px system-ui";
    return canvas.measureText(name).width;
  }
  const maxCircle = stopCircleDiameter(["Rubin"], measureLabel);

  function addLocations(locations, isVolunteer = false) {
    const groups = new Map();
    locations.forEach((location, index) => {
      const key = [location.lat, location.lon].join(",");
      if (!groups.has(key)) groups.set(key, { entries: [], index });
      groups.get(key).entries.push(location);
    });

    let colorIndex = 0;
    for (const [key, { entries, index }] of groups) {
      const first = entries[0];
      const names = entries.map(location => location.label).join(" / ");
      const label = document.createElement("strong");
      label.textContent = names;
      const popup = document.createElement("div");
      popup.append(label, document.createTextNode(first.address));

      const face = document.createElement("span");
      face.className = "pin-face";
      face.style.setProperty("--stop-color", isVolunteer ? "#6637a4" : pinColors[colorIndex++ % pinColors.length]);
      let diameter = 24;
      if (!isVolunteer) {
        const layout = fitStopCircle(entries.map(stop => stop.bubbleName || stop.label), measureLabel, maxCircle);
        diameter = layout.diameter;
        stopRadii.set(key, diameter / 2);
        face.style.fontSize = layout.fontSize + "px";
        face.style.lineHeight = layout.lineHeight + "px";
        for (const name of layout.lines) {
          const line = document.createElement("span");
          line.textContent = name;
          face.append(line);
        }
      }

      const radius = diameter / 2;
      const offset = isVolunteer && stopRadii.has(key) ? stopRadii.get(key) + radius + 2 : 0;
      const icon = L.divIcon({
        className: isVolunteer ? "pin volunteer-pin" : "pin stop-pin",
        html: face,
        iconSize: [diameter, diameter],
        iconAnchor: [radius - offset, radius],
        popupAnchor: [offset, -radius]
      });
      const marker = L.marker([first.lat, first.lon], {
        icon, title: names, alt: names, pane: isVolunteer ? "volunteerMarkers" : "markerPane"
      }).addTo(map).bindPopup(popup, { maxHeight: Math.max(80, map.getSize().y - 95) });
      marker.getElement().setAttribute("aria-label", names);
      bounds.extend(marker.getLatLng());

      const time = document.createElement("p");
      time.setAttribute("aria-live", "polite");
      popup.append(time);
      const current = { ...first, index, isVolunteer };
      let selection = 0;
      marker.on("popupopen", async () => {
        marker.getElement().classList.add("selected");
        const origin = previous;
        previous = current;
        const request = ++selection;
        if (!origin) {
          time.textContent = "Select another marker to see the drive time.";
          return;
        }
        const isCurrent = () => selection === request && marker.isPopupOpen();
        time.textContent = "Calculating drive time from " + origin.label + "…";
        try {
          const minutes = await estimateDrive(origin, current, isCurrent);
          if (isCurrent()) time.textContent = "Estimated drive from " + origin.label + ": " + minutes + " min";
        } catch {
          if (isCurrent()) time.textContent = "Drive time from " + origin.label + " is unavailable.";
        }
      });
      marker.on("popupclose", () => marker.getElement().classList.remove("selected"));
    }
    reset.disabled = !bounds.isValid();
  }

  function fitAll() {
    if (!bounds.isValid()) return;
    const { x, y } = map.getSize();
    map.fitBounds(bounds, {
      padding: [Math.min(55, x / 6), Math.min(45, y / 5)],
      maxZoom: 14,
      animate: false
    });
  }
  reset.addEventListener("click", () => {
    previous = null;
    map.closePopup();
    fitAll();
  });
  map.on("resize", fitAll);
  addLocations(stops);
  fitAll();
  return volunteers => {
    addLocations(volunteers, true);
    if (!map.getPane("popupPane").hasChildNodes()) fitAll();
  };
}
function stopCircleDiameter(names, measure) {
  const width = Math.max(...names.map(name => measure(name)));
  const height = names.length * 14;
  return Math.max(32, 2 * Math.ceil(Math.hypot(width + 10, height + 8) / 2));
}

function wrapStopName(name, maxWidth, measure) {
  const lines = [];
  let line = "";
  for (const character of name) {
    if (line && measure(line + character) > maxWidth) {
      lines.push(line);
      line = "";
    }
    line += character;
  }
  if (line) lines.push(line);
  return lines;
}

function fitStopCircle(names, measure, maxCircle) {
  const naturalSize = stopCircleDiameter(names, measure);
  if (naturalSize <= maxCircle) {
    return { diameter: naturalSize, lines: names, fontSize: 12, lineHeight: 14 };
  }

  const diameter = maxCircle;
  const innerDiameter = diameter - 6;
  for (let fontSize = 12; fontSize >= 7; fontSize--) {
    const textWidth = text => measure(text, fontSize);
    const lineHeight = fontSize;
    for (let maxLines = names.length; maxLines * lineHeight < innerDiameter; maxLines++) {
      const maxWidth = Math.sqrt(innerDiameter ** 2 - (maxLines * lineHeight) ** 2);
      const lines = names.flatMap(name => wrapStopName(name, maxWidth, textWidth));
      if (lines.length <= maxLines && lines.every(line => textWidth(line) <= maxWidth)) {
        return { diameter, lines, fontSize, lineHeight };
      }
    }
  }

  return { diameter, lines: names, fontSize: 7, lineHeight: 7 };
}

restoreMap();
