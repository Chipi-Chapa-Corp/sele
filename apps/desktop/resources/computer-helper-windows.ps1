# Sele's explicit-consent Windows desktop backend. JSON-lines on stdio; no network listener.
$ErrorActionPreference = "Stop"

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom

Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class SeleDesktopNative {
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;

    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x01000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern short VkKeyScanW(char ch);

    public static void InitDpi() {
        try {
            if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) {
                SetProcessDPIAware();
            }
        } catch {
            try { SetProcessDPIAware(); } catch {}
        }
    }

    public static int[] GetBounds() {
        return new int[] {
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        };
    }

    public static object[] Screenshot() {
        int[] b = GetBounds();
        int left = b[0], top = b[1], width = b[2], height = b[3];
        if (width <= 0 || height <= 0) {
            throw new InvalidOperationException("Could not determine Windows virtual screen bounds.");
        }
        using (Bitmap bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
            using (Graphics g = Graphics.FromImage(bmp)) {
                g.CopyFromScreen(left, top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
            }
            using (MemoryStream ms = new MemoryStream()) {
                bmp.Save(ms, ImageFormat.Png);
                return new object[] { Convert.ToBase64String(ms.ToArray()), width, height };
            }
        }
    }

    private static void Send(INPUT[] inputs) {
        if (inputs.Length == 0) return;
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != (uint)inputs.Length) {
            throw new InvalidOperationException("Windows SendInput failed.");
        }
    }

    public static void Move(double x, double y) {
        int[] b = GetBounds();
        int width = b[2], height = b[3];
        if (x < 0 || x >= width || y < 0 || y >= height) {
            throw new ArgumentOutOfRangeException("Coordinates are outside the shared desktop.");
        }
        int nx = width > 1 ? (int)Math.Round(x * 65535.0 / (width - 1)) : 0;
        int ny = height > 1 ? (int)Math.Round(y * 65535.0 / (height - 1)) : 0;
        INPUT[] inputs = new INPUT[1];
        inputs[0].type = INPUT_MOUSE;
        inputs[0].U.mi.dx = nx;
        inputs[0].U.mi.dy = ny;
        inputs[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        Send(inputs);
    }

    public static void Button(int button, bool down) {
        uint flag;
        if (button == 1) flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        else if (button == 2) flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        else if (button == 3) flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        else throw new ArgumentException("Unsupported mouse button.");
        INPUT[] inputs = new INPUT[1];
        inputs[0].type = INPUT_MOUSE;
        inputs[0].U.mi.dwFlags = flag;
        Send(inputs);
    }

    public static void Scroll(double dx, double dy) {
        List<INPUT> list = new List<INPUT>();
        if (Math.Abs(dy) > 0.001) {
            INPUT inp = new INPUT();
            inp.type = INPUT_MOUSE;
            inp.U.mi.dwFlags = MOUSEEVENTF_WHEEL;
            inp.U.mi.mouseData = unchecked((uint)(int)Math.Round(-dy * 3.0));
            list.Add(inp);
        }
        if (Math.Abs(dx) > 0.001) {
            INPUT inp = new INPUT();
            inp.type = INPUT_MOUSE;
            inp.U.mi.dwFlags = MOUSEEVENTF_HWHEEL;
            inp.U.mi.mouseData = unchecked((uint)(int)Math.Round(dx * 3.0));
            list.Add(inp);
        }
        Send(list.ToArray());
    }

    private static ushort ResolveVk(string item, out bool needShift) {
        needShift = false;
        string lower = item.ToLowerInvariant();
        switch (lower) {
            case "ctrl": case "control": return 0x11;
            case "alt": return 0x12;
            case "shift": return 0x10;
            case "super": case "meta": case "cmd": case "win": return 0x5B;
            case "enter": case "return": return 0x0D;
            case "tab": return 0x09;
            case "escape": case "esc": return 0x1B;
            case "backspace": return 0x08;
            case "delete": return 0x2E;
            case "home": return 0x24;
            case "end": return 0x23;
            case "pageup": return 0x21;
            case "pagedown": return 0x22;
            case "left": case "arrowleft": return 0x25;
            case "up": case "arrowup": return 0x26;
            case "right": case "arrowright": return 0x27;
            case "down": case "arrowdown": return 0x28;
            case "space": return 0x20;
        }
        if (lower.StartsWith("f") && lower.Length >= 2) {
            int fnum;
            if (int.TryParse(lower.Substring(1), out fnum) && fnum >= 1 && fnum <= 12) {
                return (ushort)(0x6F + fnum);
            }
        }
        if (item.Length == 1) {
            short vk = VkKeyScanW(item[0]);
            if (vk != -1) {
                needShift = ((vk >> 8) & 1) != 0;
                return (ushort)(vk & 0xFF);
            }
        }
        throw new ArgumentException("Unsupported key: " + item);
    }

    public static void KeyChord(string chord) {
        string[] parts = chord.Split('+');
        List<ushort> vks = new List<ushort>();
        foreach (string part in parts) {
            bool needShift;
            ushort vk = ResolveVk(part, out needShift);
            if (needShift && !vks.Contains(0x10)) {
                vks.Add(0x10);
            }
            vks.Add(vk);
        }
        List<INPUT> inputs = new List<INPUT>();
        foreach (ushort vk in vks) {
            INPUT down = new INPUT();
            down.type = INPUT_KEYBOARD;
            down.U.ki.wVk = vk;
            inputs.Add(down);
        }
        for (int i = vks.Count - 1; i >= 0; i--) {
            INPUT up = new INPUT();
            up.type = INPUT_KEYBOARD;
            up.U.ki.wVk = vks[i];
            up.U.ki.dwFlags = KEYEVENTF_KEYUP;
            inputs.Add(up);
        }
        Send(inputs.ToArray());
    }

    public static void TypeText(string text) {
        if (text.Length > 10000) {
            throw new ArgumentException("Text exceeds 10000 characters.");
        }
        List<INPUT> inputs = new List<INPUT>();
        foreach (char ch in text) {
            if (ch == '\n') {
                INPUT down = new INPUT { type = INPUT_KEYBOARD };
                down.U.ki.wVk = 0x0D;
                INPUT up = new INPUT { type = INPUT_KEYBOARD };
                up.U.ki.wVk = 0x0D;
                up.U.ki.dwFlags = KEYEVENTF_KEYUP;
                inputs.Add(down);
                inputs.Add(up);
            } else if (ch == '\t') {
                INPUT down = new INPUT { type = INPUT_KEYBOARD };
                down.U.ki.wVk = 0x09;
                INPUT up = new INPUT { type = INPUT_KEYBOARD };
                up.U.ki.wVk = 0x09;
                up.U.ki.dwFlags = KEYEVENTF_KEYUP;
                inputs.Add(down);
                inputs.Add(up);
            } else {
                INPUT down = new INPUT { type = INPUT_KEYBOARD };
                down.U.ki.wScan = ch;
                down.U.ki.dwFlags = KEYEVENTF_UNICODE;
                INPUT up = new INPUT { type = INPUT_KEYBOARD };
                up.U.ki.wScan = ch;
                up.U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                inputs.Add(down);
                inputs.Add(up);
            }
        }
        Send(inputs.ToArray());
    }
}
"@

[SeleDesktopNative]::InitDpi()
$connected = $false

function Write-JsonLine($obj) {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
    [Console]::Out.Flush()
}

function Invoke-CommandObject($cmd) {
    $action = [string]$cmd.action
    if ($action -eq "probe") {
        return @{
            modes = @(@{ mode = "current-desktop"; available = $true })
        }
    }
    if ($action -eq "connect") {
        $mode = if ($cmd.mode) { [string]$cmd.mode } else { "current-desktop" }
        if ($mode -ne "current-desktop") {
            throw "Only current desktop sharing is supported on Windows."
        }
        $null = [SeleDesktopNative]::Screenshot()
        $script:connected = $true
        return @{ mode = "current-desktop"; backend = "windows" }
    }
    if ($action -eq "disconnect") {
        $script:connected = $false
        return @{}
    }
    if (-not $script:connected) {
        throw "Connect desktop sharing in Settings -> Browser before using computer_use."
    }
    if ($action -eq "screenshot") {
        $shot = [SeleDesktopNative]::Screenshot()
        return @{ data = [string]$shot[0]; width = [int]$shot[1]; height = [int]$shot[2] }
    }
    if ($action -eq "move") {
        [SeleDesktopNative]::Move([double]$cmd.x, [double]$cmd.y)
        return @{ success = $true }
    }
    if ($action -eq "click") {
        [SeleDesktopNative]::Move([double]$cmd.x, [double]$cmd.y)
        $btn = if ($null -ne $cmd.button) { [int]$cmd.button } else { 1 }
        $count = if ($null -ne $cmd.count) { [Math]::Min(3, [Math]::Max(1, [int]$cmd.count)) } else { 1 }
        for ($i = 0; $i -lt $count; $i++) {
            [SeleDesktopNative]::Button($btn, $true)
            [SeleDesktopNative]::Button($btn, $false)
        }
        return @{ success = $true }
    }
    if ($action -eq "drag") {
        [SeleDesktopNative]::Move([double]$cmd.x, [double]$cmd.y)
        [SeleDesktopNative]::Button(1, $true)
        try {
            [SeleDesktopNative]::Move([double]$cmd.toX, [double]$cmd.toY)
        } finally {
            [SeleDesktopNative]::Button(1, $false)
        }
        return @{ success = $true }
    }
    if ($action -eq "key") {
        [SeleDesktopNative]::KeyChord([string]$cmd.key)
        return @{ success = $true }
    }
    if ($action -eq "type") {
        [SeleDesktopNative]::TypeText([string]$cmd.text)
        return @{ success = $true }
    }
    if ($action -eq "scroll") {
        $dx = if ($null -ne $cmd.dx) { [Math]::Max(-2000.0, [Math]::Min(2000.0, [double]$cmd.dx)) } else { 0.0 }
        $dy = if ($null -ne $cmd.dy) { [Math]::Max(-2000.0, [Math]::Min(2000.0, [double]$cmd.dy)) } else { 0.0 }
        [SeleDesktopNative]::Scroll($dx, $dy)
        return @{ success = $true }
    }
    throw "Unsupported computer action."
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }
    try {
        $cmd = $trimmed | ConvertFrom-Json
    } catch {
        continue
    }
    try {
        $result = Invoke-CommandObject $cmd
        Write-JsonLine @{ id = $cmd.id; result = $result }
    } catch {
        Write-JsonLine @{ id = $cmd.id; error = $_.Exception.Message }
    }
}
