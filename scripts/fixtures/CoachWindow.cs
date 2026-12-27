using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

// A test instrument, with no interface to the policy. Only the fixture's own
// movement events and a single post-test cleanup check reach the test log.
sealed class CoachWindow : Form {
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    readonly HashSet<Keys> held = new HashSet<Keys>();
    readonly string log;
    readonly int horizontal;
    int x = 128, y = 198;

    CoachWindow(string title, string file, bool reverse) {
        Text = title;
        log = file;
        horizontal = reverse ? -32 : 32;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(640, 360);
        DoubleBuffered = true;
        Shown += delegate {
            Activate();
            Record("ready");
            var reader = new System.Threading.Thread(delegate() {
                while (true) {
                    string command = Console.ReadLine();
                    if (command == "check") BeginInvoke((Action)CheckReleased);
                    else if (command == null || command == "close") {
                        BeginInvoke((Action)Close);
                        break;
                    }
                }
            }) { IsBackground = true };
            reader.Start();
        };
    }
    void Record(string text) { File.AppendAllText(log, text + Environment.NewLine); }
    void CheckReleased() {
        foreach (Keys key in new[] { Keys.W, Keys.A, Keys.S, Keys.D, Keys.Up, Keys.Down,
                                    Keys.Left, Keys.Right, Keys.Space, Keys.LButton, Keys.RButton }) {
            if ((GetAsyncKeyState((int)key) & 0x8000) != 0) { Record("held"); return; }
        }
        Record(held.Count == 0 ? "released" : "held");
    }
    protected override bool IsInputKey(Keys key) { return true; }
    protected override void OnKeyDown(KeyEventArgs e) {
        if (held.Contains(e.KeyCode)) return;
        switch (e.KeyCode) {
            case Keys.Right: case Keys.D: x += horizontal; break;
            case Keys.Left: case Keys.A: x -= horizontal; break;
            case Keys.Up: case Keys.W: y -= 18; break;
            case Keys.Down: case Keys.S: y += 18; break;
            default: return;
        }
        held.Add(e.KeyCode);
        x = Math.Max(14, Math.Min(x, 626));
        y = Math.Max(14, Math.Min(y, 346));
        Record("down " + e.KeyCode);
        Invalidate();
    }
    protected override void OnKeyUp(KeyEventArgs e) {
        if (held.Remove(e.KeyCode)) Record("up " + e.KeyCode);
    }
    protected override void OnPaint(PaintEventArgs e) {
        e.Graphics.Clear(Color.FromArgb(30, 30, 30));
        e.Graphics.FillRectangle(Brushes.LimeGreen, 239, 177, 42, 42);
        e.Graphics.FillRectangle(Brushes.DodgerBlue, x - 13, y - 13, 26, 26);
    }
    [STAThread] static void Main(string[] args) {
        if (args.Length != 2) return;
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Application.Run(new CoachWindow(args[0], args[1], Environment.GetEnvironmentVariable("FIXTURE_REVERSE") == "1"));
    }
}
