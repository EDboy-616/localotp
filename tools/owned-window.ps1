# 只查找本线程所在桌面、标题和本轮进程 PID 均匹配的顶层产品窗口。
if (-not ('Native.OwnedWindow' -as [type])) {
  Add-Type -Namespace Native -Name OwnedWindow -MemberDefinition @'
[DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
[DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
public static IntPtr FindMain(uint pid) {
  IntPtr hwnd = IntPtr.Zero;
  while ((hwnd = FindWindowEx(IntPtr.Zero, hwnd, null, "LocalOTP")) != IntPtr.Zero) {
    uint owner;
    GetWindowThreadProcessId(hwnd, out owner);
    if (owner == pid) return hwnd;
  }
  return IntPtr.Zero;
}
'@
}
