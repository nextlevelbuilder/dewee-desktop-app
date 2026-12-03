// WPF fixture for the Computer Use P0 spike. Same JSON-lines protocol as the
// Win32 fixture (src/bin/fixture.rs): events on stdout, commands on stdin.
// Usage: fixture-wpf.exe --label A --x 100 --y 100
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;

namespace CuP0
{
    public static class WpfProgram
    {
        static string Arg(string[] args, string name, string dflt)
        {
            var i = Array.IndexOf(args, name);
            return i >= 0 && i + 1 < args.Length ? args[i + 1] : dflt;
        }

        public static void Main(string[] args)
        {
            // A WinExe with redirected pipes has no console, so the console encoding
            // cannot be set; wrap the raw standard streams in UTF-8 instead.
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
            Console.SetIn(new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)));
            WpfFixture.Run(Arg(args, "--label", "A"),
                int.Parse(Arg(args, "--x", "100"), System.Globalization.CultureInfo.InvariantCulture),
                int.Parse(Arg(args, "--y", "100"), System.Globalization.CultureInfo.InvariantCulture));
        }
    }

    public static class WpfFixture
    {
        [DllImport("user32.dll")] static extern bool EnableWindow(IntPtr h, bool enable);
        [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
        [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int index, int value);
        [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
        const int GWL_EXSTYLE = -20;
        const int WS_EX_NOACTIVATE = 0x08000000;

        static readonly object OutLock = new object();
        static string label = "A";
        static Window main;
        static IntPtr hwnd;
        static StackPanel panel;
        static TextBox edit;
        static CheckBox check;
        static Window modal;
        static long submits;
        static long textEvents;

        static long NowUs() { return DateTime.UtcNow.ToFileTimeUtc() / 10; }

        static void Emit(Dictionary<string, object> v)
        {
            v["ts"] = NowUs();
            var line = Json(v);
            lock (OutLock) { Console.Out.WriteLine(line); Console.Out.Flush(); }
        }

        // Minimal JSON writer for flat objects of strings, integers and booleans.
        static string Json(Dictionary<string, object> v)
        {
            var sb = new StringBuilder("{");
            var first = true;
            foreach (var kv in v)
            {
                if (!first) sb.Append(',');
                first = false;
                Str(sb, kv.Key);
                sb.Append(':');
                switch (kv.Value)
                {
                    case null: sb.Append("null"); break;
                    case bool b: sb.Append(b ? "true" : "false"); break;
                    case string s: Str(sb, s); break;
                    default: sb.Append(Convert.ToString(kv.Value, System.Globalization.CultureInfo.InvariantCulture)); break;
                }
            }
            return sb.Append('}').ToString();
        }

        static void Str(StringBuilder sb, string s)
        {
            sb.Append('"');
            foreach (var c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }

        static Dictionary<string, object> Ev(string ev)
        {
            return new Dictionary<string, object> { ["ev"] = ev, ["label"] = label };
        }

        static void NoActivate(Window w)
        {
            w.SourceInitialized += (s, e) =>
            {
                var h = new WindowInteropHelper(w).Handle;
                SetWindowLong(h, GWL_EXSTYLE, GetWindowLong(h, GWL_EXSTYLE) | WS_EX_NOACTIVATE);
            };
        }

        static TextBox NewEdit()
        {
            var t = new TextBox { Width = 320, Margin = new Thickness(8) };
            AutomationProperties.SetAutomationId(t, "101");
            AutomationProperties.SetName(t, "Name");
            t.TextChanged += (s, e) =>
            {
                textEvents++;
                var v = Ev("text"); v["text"] = t.Text; Emit(v);
            };
            return t;
        }

        static void State()
        {
            var v = Ev("state");
            v["text"] = edit.Text;
            v["checked"] = check.IsChecked == true;
            v["submits"] = submits;
            v["text_events"] = textEvents;
            v["modal"] = modal != null;
            v["enabled"] = IsWindowEnabled(hwnd);
            v["exstyle"] = GetWindowLong(hwnd, GWL_EXSTYLE);
            Emit(v);
        }

        static void Command(string line)
        {
            switch (line.Trim())
            {
                case "state": State(); break;
                case "recreate_edit":
                    {
                        var text = edit.Text;
                        var i = panel.Children.IndexOf(edit);
                        panel.Children.Remove(edit);
                        edit = NewEdit();
                        edit.Text = text;
                        panel.Children.Insert(i, edit);
                        Emit(Ev("recreated"));
                        break;
                    }
                case "open_modal":
                    if (modal == null)
                    {
                        // Same shape as the Win32 fixture: an owned window plus a disabled
                        // owner, without ShowDialog (which would take the foreground).
                        modal = new Window { Title = "Fixture modal", Width = 220, Height = 90, Owner = main,
                            ShowActivated = false, ShowInTaskbar = false, Left = main.Left + 20, Top = main.Top + 20,
                            WindowStartupLocation = WindowStartupLocation.Manual };
                        NoActivate(modal);
                        modal.Show();
                        EnableWindow(hwnd, false);
                        Emit(Ev("modal_open"));
                    }
                    break;
                case "close_modal":
                    if (modal != null)
                    {
                        EnableWindow(hwnd, true);
                        modal.Close();
                        modal = null;
                        Emit(Ev("modal_closed"));
                    }
                    break;
                case "quit":
                    main.Dispatcher.InvokeShutdown();
                    break;
            }
        }

        public static void Run(string lbl, int x, int y)
        {
            label = lbl;
            var ui = new Thread(() => UiThread(x, y));
            ui.SetApartmentState(ApartmentState.STA);
            ui.Start();
            ui.Join();
        }

        static void UiThread(int x, int y)
        {
            main = new Window
            {
                Title = "CuP0Fixture WPF " + label,
                Width = 440, Height = 210, Left = x, Top = y,
                WindowStartupLocation = WindowStartupLocation.Manual,
                ShowActivated = false, ShowInTaskbar = false, ResizeMode = ResizeMode.NoResize,
            };
            NoActivate(main);
            panel = new StackPanel();
            edit = NewEdit();
            var submit = new Button { Content = "Submit", Width = 120, Margin = new Thickness(8) };
            AutomationProperties.SetAutomationId(submit, "102");
            submit.Click += (s, e) =>
            {
                submits++;
                var v = Ev("submit"); v["count"] = submits; v["text"] = edit.Text; v["checked"] = check.IsChecked == true; Emit(v);
            };
            check = new CheckBox { Content = "Đồng ý (agree)", Margin = new Thickness(8) };
            AutomationProperties.SetAutomationId(check, "103");
            RoutedEventHandler onCheck = (s, e) => { var v = Ev("check"); v["checked"] = check.IsChecked == true; Emit(v); };
            check.Checked += onCheck;
            check.Unchecked += onCheck;
            panel.Children.Add(edit);
            panel.Children.Add(submit);
            panel.Children.Add(check);
            main.Content = panel;
            main.Activated += (s, e) => Emit(Ev("activate"));
            main.Show();
            hwnd = new WindowInteropHelper(main).Handle;
            var ready = Ev("ready");
            ready["pid"] = Environment.ProcessId;
            ready["hwnd"] = hwnd.ToInt64();
            ready["edit_hwnd"] = 0;
            ready["dpi"] = GetDpiForWindow(hwnd);
            ready["toolkit"] = "wpf";
            Emit(ready);

            var disp = Dispatcher.CurrentDispatcher;
            var reader = new Thread(() =>
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    var l = line;
                    disp.BeginInvoke(new Action(() => Command(l)));
                    if (l.Trim() == "quit") break;
                }
                // stdin closed: the supervisor is gone. Leave, as the Win32 fixture does.
                disp.BeginInvoke(new Action(() => disp.InvokeShutdown()));
                Thread.Sleep(2000);
                Environment.Exit(0);
            }) { IsBackground = true };
            reader.Start();
            Dispatcher.Run();
        }
    }
}
