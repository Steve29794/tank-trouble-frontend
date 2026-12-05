export default defineNuxtRouteMiddleware((to) => {
  if (import.meta.server) return;

  const { token, hydrateSession } = useAuth();
  hydrateSession();
  const authPages = ["/login", "/register"];
  // 静态托管可能给目录路由补上尾斜杠。
  const isAuthPage = authPages.includes(to.path.replace(/\/+$/, ""));
  const redirect = !token.value && !isAuthPage ? "/login" : token.value && isAuthPage ? "/" : null;
  if (!redirect) return;

  const nuxtApp = useNuxtApp();
  if (nuxtApp.isHydrating && nuxtApp.payload.serverRendered) {
    // 会话只在浏览器可读；首次跳转时重新加载目标页，避免用另一页的 HTML 做 hydration。
    const { href } = useRouter().resolve(redirect);
    return navigateTo(href, { external: true, replace: true });
  }
  return navigateTo(redirect, { replace: true });
});
