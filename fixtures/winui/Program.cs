// WinUI 3 fixture for the Computer Use P0 spike. Same JSON-lines protocol as
// the Win32 fixture (src/bin/fixture.rs): events on stdout, commands on stdin.
// Usage: fixture-winui.exe --label A --x 100 --y 100
using System;
using System.IO;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace CuP0
{
    public static class Program
    {
        [DllImport("user32.dll")] static extern bool EnableWindow(IntPtr h, bool enable);
        [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
        [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int index, int value);
        [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
        const int GWL_EXSTYLE = -20;
        const int WS_EX_NOACTIVATE = 0x08000000;

        static readonly object OutLock = new object();
        internal static string Label = "A";
        internal static int X = 100, Y = 100;
        static Window main;
        static IntPtr hwnd;
        static StackPanel panel;
        static TextBox edit;
        static CheckBox check;
        static Window modal;
        static long submits, textEvents;

        static string Arg(string[] args, string name, string dflt)
        {
            var i = Array.IndexOf(args, name);
            return i >= 0 && i + 1 < args.Length ? args[i + 1] : dflt;
        }

        [STAThread]
        public static void Main(string[] args)
        {
            Label = Arg(args, "--label", "A");
            X = int.Parse(Arg(args, "--x", "100"), CultureInfo.InvariantCulture);
            Y = int.Parse(Arg(args, "--y", "100"), CultureInfo.InvariantCulture);
            // A WinExe with redirected pipes has no console, so the console encoding
            // cannot be set; wrap the raw standard streams in UTF-8 instead.
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
            Console.SetIn(new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)));
            // Startup failures go to stderr, which the harness passes through to its log.
            AppDomain.CurrentDomain.UnhandledException += (_, e) => Console.Error.WriteLine("winui fixture unhandled: " + e.ExceptionObject);
            try
            {
                WinRT.ComWrappersSupport.InitializeComWrappers();
                Application.Start(_ =>
                {
                    SynchronizationContext.SetSynchronizationContext(
                        new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
                    new App();
                });
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("winui fixture failed to start: " + ex);
                Environment.Exit(3);
            }
        }

        static long NowUs() { return DateTime.UtcNow.ToFileTimeUtc() / 10; }

        static void Emit(Dictionary<string, object> v)
        {
            v["ts"] = NowUs();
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
                    default: sb.Append(Convert.ToString(kv.Value, CultureInfo.InvariantCulture)); break;
                }
            }
            sb.Append('}');
            lock (OutLock) { Console.Out.WriteLine(sb.ToString()); Console.Out.Flush(); }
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
            return new Dictionary<string, object> { ["ev"] = ev, ["label"] = Label };
        }

        static IntPtr Hwnd(Window w) { return WinRT.Interop.WindowNative.GetWindowHandle(w); }

        static void NoActivate(IntPtr h)
        {
            SetWindowLong(h, GWL_EXSTYLE, GetWindowLong(h, GWL_EXSTYLE) | WS_EX_NOACTIVATE);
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
                        // Same shape as the Win32 fixture: a second window plus a disabled
                        // owner, without activating anything.
                        modal = new Window { Title = "Fixture modal" };
                        modal.Content = new TextBlock { Text = "Fixture modal" };
                        var mh = Hwnd(modal);
                        NoActivate(mh);
                        modal.AppWindow.MoveAndResize(new Windows.Graphics.RectInt32(X + 20, Y + 20, 240, 100));
                        modal.AppWindow.Show(false);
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
                    Application.Current.Exit();
                    break;
            }
        }

        internal static void Launch()
        {
            main = new Window { Title = "CuP0Fixture WinUI " + Label };
            hwnd = Hwnd(main);
            NoActivate(hwnd);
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
            main.Activated += (s, e) =>
            {
                if (e.WindowActivationState != WindowActivationState.Deactivated) Emit(Ev("activate"));
            };
            main.AppWindow.MoveAndResize(new Windows.Graphics.RectInt32(X, Y, 460, 240));
            if (main.AppWindow.Presenter is OverlappedPresenter op) op.IsResizable = false;
            main.AppWindow.IsShownInSwitchers = false;
            // Show without activation; Window.Activate() would take the foreground.
            main.AppWindow.Show(false);

            var ready = Ev("ready");
            ready["pid"] = Environment.ProcessId;
            ready["hwnd"] = hwnd.ToInt64();
            ready["edit_hwnd"] = 0;
            ready["dpi"] = GetDpiForWindow(hwnd);
            ready["toolkit"] = "winui3";
            Emit(ready);

            var q = DispatcherQueue.GetForCurrentThread();
            var reader = new Thread(() =>
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    var l = line;
                    q.TryEnqueue(() => Command(l));
                    if (l.Trim() == "quit") break;
                }
                // stdin closed: the supervisor is gone. Leave, as the Win32 fixture does.
                q.TryEnqueue(() => Application.Current.Exit());
                Thread.Sleep(2000);
                Environment.Exit(0);
            }) { IsBackground = true };
            reader.Start();
        }
    }

    // A WinUI app without App.xaml must provide the XAML type metadata of the
    // controls library itself; without it XamlControlsResources cannot load and
    // the process ends with a stowed exception (0xC000027B).
    public class App : Application, Microsoft.UI.Xaml.Markup.IXamlMetadataProvider
    {
        readonly Microsoft.UI.Xaml.XamlTypeInfo.XamlControlsXamlMetaDataProvider meta = new();

        public Microsoft.UI.Xaml.Markup.IXamlType GetXamlType(Type type) => meta.GetXamlType(type);
        public Microsoft.UI.Xaml.Markup.IXamlType GetXamlType(string fullName) => meta.GetXamlType(fullName);
        public Microsoft.UI.Xaml.Markup.XmlnsDefinition[] GetXmlnsDefinitions() => meta.GetXmlnsDefinitions();

        protected override void OnLaunched(LaunchActivatedEventArgs args)
        {
            Resources.MergedDictionaries.Add(new XamlControlsResources());
            Program.Launch();
        }
    }
}
