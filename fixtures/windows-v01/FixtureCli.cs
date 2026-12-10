// Offline synthetic CLI. No provider, filesystem writes, network, or echo of arguments/input.
using System;
using System.Threading;

/// <summary>Owned test executable: report version, first-frame argument integrity and receipt lengths only.</summary>
internal static class FixtureCli {
    /// <summary>Return a fixed version or acknowledge bounded synthetic stdin records after a short read delay.</summary>
    public static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--version") { Console.WriteLine("0.0.1"); return 0; }
        int model = Array.IndexOf(args, "--model");
        bool valid = model >= 0 && model + 1 < args.Length && args[model + 1] == "fixture model" && Array.IndexOf(args, "--print") >= 0;
        Console.WriteLine(valid ? "ready:argv-ok" : "bad-argv");
        Console.Out.Flush();
        if (!valid) return 2;
        Thread.Sleep(600);
        int count = 0;
        string line;
        while ((line = Console.ReadLine()) != null) {
            Console.WriteLine("ack:" + (++count) + ":" + line.Length);
            Console.Out.Flush();
        }
        return 0;
    }
}
