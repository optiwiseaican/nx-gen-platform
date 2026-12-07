// The NxGen Windows service: a small host that Windows can start, stop and restart.
//
// It starts NxGen.exe as Node with resources\service-host\service-host.js (which runs the built-in database
// and the NxGen service) and keeps that process's standard input open. When Windows stops the service, or
// shuts down, the input is closed: service-host.js then stops the NxGen service and the database in order.
// If the host process ends by itself, this service ends with an error and Windows restarts it (the recovery
// actions the installer sets).
//
// Built by scripts/package.mjs with the C# compiler that is part of Windows (.NET Framework 4), so it is
// written in C# 5: no string interpolation, no "?." operator.
using System;
using System.Collections;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.ServiceProcess;

[assembly: AssemblyTitle("NxGen Windows service")]
[assembly: AssemblyProduct("NxGen Compliance Platform")]
[assembly: AssemblyCompany("CRESCENT SCIENTIFIC PVT. LTD.")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

namespace NxGen
{
    public sealed class NxGenService : ServiceBase
    {
        private Process host;
        private volatile bool stopping;

        public NxGenService()
        {
            ServiceName = "NxGen";
            CanStop = true;
            CanShutdown = true;
            AutoLog = false;
        }

        public static void Main()
        {
            ServiceBase.Run(new NxGenService());
        }

        // ...\NxGen\resources\service\NxGenService.exe -> ...\NxGen\resources
        private static string ResourcesDirectory()
        {
            return Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
        }

        private static void Log(string line)
        {
            try
            {
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NxGen", "logs");
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, "service-wrapper.log"), DateTime.UtcNow.ToString("o") + " " + line + Environment.NewLine);
            }
            catch (Exception)
            {
                // The log is a help, never a reason to fail.
            }
        }

        protected override void OnStart(string[] args)
        {
            string resources = ResourcesDirectory();
            string exe = Path.Combine(Path.GetFullPath(Path.Combine(resources, "..")), "NxGen.exe");
            string script = Path.Combine(resources, "service-host", "service-host.js");
            if (!File.Exists(exe) || !File.Exists(script))
            {
                Log("Not found: " + exe + " or " + script);
                throw new FileNotFoundException("NxGen is not installed where this service expects it", script);
            }

            ProcessStartInfo info = new ProcessStartInfo(exe, "\"" + script + "\"");
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;
            info.WorkingDirectory = resources;
            // Windows gives a service the system variables as they were when the computer started. Software
            // installed since then (the IDS camera software sets some) is read from the registry here.
            try
            {
                foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables(EnvironmentVariableTarget.Machine))
                {
                    string name = Convert.ToString(entry.Key);
                    string value = Convert.ToString(entry.Value);
                    if (String.IsNullOrEmpty(name) || String.IsNullOrEmpty(value)) continue;
                    string upper = name.ToUpperInvariant();
                    if (upper == "TEMP" || upper == "TMP" || upper == "USERNAME") continue;
                    info.EnvironmentVariables[name] = value;
                }
            }
            catch (Exception e)
            {
                Log("System variables not read: " + e.Message);
            }
            info.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
            info.EnvironmentVariables["NXGEN_HOST_STOP"] = "stdin";

            stopping = false;
            host = new Process();
            host.StartInfo = info;
            host.EnableRaisingEvents = true;
            host.Exited += OnHostExited;
            host.Start();
            Log("Started NxGen service host, process " + host.Id);
        }

        private void OnHostExited(object sender, EventArgs e)
        {
            if (stopping) return;
            int code = 1;
            try
            {
                code = host.ExitCode;
            }
            catch (Exception)
            {
                code = 1;
            }
            Log("The NxGen service host ended by itself (exit " + code + "); Windows restarts the service");
            // Ending without reporting "stopped" is what makes Windows apply the recovery actions.
            Environment.Exit(code != 0 ? code : 1);
        }

        protected override void OnStop()
        {
            try
            {
                RequestAdditionalTime(100000);
            }
            catch (Exception)
            {
                // Not available during some shutdown paths.
            }
            StopHost(75000);
        }

        protected override void OnShutdown()
        {
            // Windows allows little time at shutdown; the database recovers by itself if it is cut short.
            StopHost(15000);
        }

        private void StopHost(int waitMilliseconds)
        {
            stopping = true;
            Process p = host;
            if (p == null) return;
            try
            {
                if (p.HasExited) return;
                p.StandardInput.Close();
                if (p.WaitForExit(waitMilliseconds))
                {
                    Log("NxGen service host stopped");
                    return;
                }
                Log("The NxGen service host did not stop in time; ending it");
                ProcessStartInfo kill = new ProcessStartInfo("taskkill.exe", "/PID " + p.Id + " /T /F");
                kill.UseShellExecute = false;
                kill.CreateNoWindow = true;
                using (Process k = Process.Start(kill))
                {
                    k.WaitForExit(15000);
                }
            }
            catch (Exception e)
            {
                Log("Stopping: " + e.Message);
            }
        }
    }
}
