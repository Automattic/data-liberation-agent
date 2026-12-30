// Reduced from https://assets.manuscdn.com/manus-space-dispatcher/spaceEditor-<hash>.js:
// the same custom elements, nested open shadow roots, deferred badge render and
// re-creation of a removed root, without the editor, telemetry and artwork. The
// badge is painted solid magenta so a screenshot can be checked for it.
"use strict";(()=>{
class ContentRoot extends HTMLElement{
constructor(){super();this.attachShadow({mode:"open"})}
connectedCallback(){let n=document.createElement("div");n.id="content-root";this.shadowRoot.appendChild(n);
Promise.resolve().then(()=>Promise.resolve()).then(()=>{let c=document.createElement("div");c.innerHTML="<footer-watermark></footer-watermark>";n.appendChild(c)})}
}
class Watermark extends HTMLElement{
constructor(){super();this.attachShadow({mode:"open"})}
connectedCallback(){this.shadowRoot.innerHTML=`<style>
.root{z-index:10000;position:fixed;right:16px;bottom:16px;width:150px;height:40px;background:#f0f;color:#f0f}
.tooltip{position:absolute;bottom:46px;right:0;width:280px;opacity:0;visibility:hidden}
</style><div class="root"><span>Made with Manus</span><div class="tooltip"><a href="https://manus.im/report">Report</a></div></div>`}
}
customElements.define("manus-content-root",ContentRoot);
customElements.define("footer-watermark",Watermark);
let t=()=>{document.querySelector("manus-content-root")||document.body.appendChild(document.createElement("manus-content-root"))};
t();new MutationObserver(t).observe(document.body,{childList:true,subtree:true});
})();
