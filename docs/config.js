(function () {
  var path = window.location.pathname || "/";
  var base = path.replace(/\/(?:index\.html|stream\.html|admin\.html)?$/, "");
  if (base === "/") base = "";
  window.__CONFIG_JS__ = { path_prefix: base };
})();