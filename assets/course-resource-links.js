(function () {
  "use strict";

  var resources = [
    {
      code: "MAP",
      title: "知识图谱",
      description: "浏览课程模块、章节、知识点及其关联关系",
      href: "./knowledge-map/?release=20261128-final2"
    },
    {
      code: "TREE",
      title: "课程知识树",
      description: "沿自然树结构学习课程内容并进入配套练习",
      href: "./knowledge-tree/"
    }
  ];

  function createLinks(modifier) {
    var section = document.createElement("section");
    section.className = "course-resource-links" + (modifier ? " " + modifier : "");
    section.setAttribute("aria-label", "课程知识入口");

    var heading = document.createElement("div");
    heading.className = "course-resource-links__heading";
    heading.innerHTML = "<span>COURSE RESOURCES</span><strong>课程知识入口</strong>";
    section.appendChild(heading);

    var grid = document.createElement("div");
    grid.className = "course-resource-links__grid";
    resources.forEach(function (resource) {
      var link = document.createElement("a");
      link.className = "course-resource-card";
      link.href = resource.href;
      link.setAttribute("aria-label", "打开" + resource.title);
      link.innerHTML =
        '<span class="course-resource-card__code">' + resource.code + '</span>' +
        '<strong>' + resource.title + '</strong>' +
        '<small>' + resource.description + '</small>';
      grid.appendChild(link);
    });
    section.appendChild(grid);
    return section;
  }

  function mount() {
    var desktopPage = document.querySelector(".experience--course .course-index-page");
    if (desktopPage && !desktopPage.querySelector(".course-resource-links")) {
      var moduleList = desktopPage.querySelector(".course-module-list");
      desktopPage.insertBefore(createLinks("course-resource-links--desktop"), moduleList);
    }

    var mobilePage = document.querySelector(".experience--course .course-mobile-list");
    if (mobilePage && !mobilePage.querySelector(".course-resource-links")) {
      mobilePage.insertBefore(createLinks("course-resource-links--mobile"), mobilePage.firstChild);
    }
  }

  var observer = new MutationObserver(mount);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();

  document.addEventListener("click", function (event) {
    var trigger = event.target.closest("button, a");
    if (!trigger) return;
    var label = (trigger.textContent || "").replace(/\s+/g, "");
    var target = "";
    var isCourse = trigger.closest(".mobile-section--course, .reference-entry--course");
    var isPractice = trigger.closest(".mobile-section--projects, .reference-entry--projects");
    if (isCourse || label.indexOf("课程探索") !== -1) target = "./knowledge-tree/?release=student-center-20261129";
    if (isPractice || label.indexOf("课程实践") !== -1) target = "./spiderlab/?release=20261129";
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
    window.location.assign(target);
  }, true);
})();
