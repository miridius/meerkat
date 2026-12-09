defmodule Meerkat.GateLockTest do
  # Runs the repo's real scripts/gate-lock.sh in a git repo of its own. Each
  # gate is a bash port that takes a slot, then prints a line and, where the
  # test must end it, waits for its stdin to close.
  use ExUnit.Case, async: true

  import Meerkat.TestHelpers,
    only: [eventually: 2, git: 2, gate_lock_port: 2, gate_lock_port: 3, hold_gate_slot: 1]

  # macOS has lockf(1) and Linux flock(1); either locks the file open on fd 8.
  @lockf System.find_executable("lockf")
  @lock_fd_8 if @lockf, do: "lockf -s -t 0 8", else: "flock -n -E 75 8"

  @waiting "gate-lock: waiting for one of this repo's 2 gate slots, behind any gates that started waiting first."

  setup do
    repo = Meerkat.TestHelpers.make_git_repo("meerkat-gate-lock")
    on_exit(fn -> File.rm_rf!(repo) end)
    {:ok, repo: repo}
  end

  test "a gate takes a free slot at once, saying nothing, and keeps no ticket", ctx do
    gate = gate_lock_port(ctx.repo, "echo ran")

    assert_receive {^gate, {:data, {:eol, line}}}
    assert line == "ran"
    assert tickets(ctx.repo) == []
    assert_receive {^gate, {:exit_status, 0}}
  end

  test "two gates run at once and a third waits, saying so, until one ends", ctx do
    first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)

    third = gate_lock_port(ctx.repo, "echo third ran")
    assert_receive {^third, {:data, {:eol, @waiting}}}
    refute_receive {^third, {:data, {:eol, "third ran"}}}, 1_500

    Port.close(first)
    assert_receive {^third, {:data, {:eol, "gate-lock: got a slot after " <> _}}}
    assert_receive {^third, {:data, {:eol, "third ran"}}}
    assert_receive {^third, {:exit_status, 0}}
  end

  test "gates in all worktrees of a repo share the slots", ctx do
    git(ctx.repo, ~w(-c user.name=t -c user.email=t@t.t commit -q --allow-empty -m base))
    linked = Path.join(ctx.repo, "linked")
    git(ctx.repo, ["worktree", "add", "-q", linked])

    _first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)

    gate = gate_lock_port(linked, "echo linked ran")
    assert_receive {^gate, {:data, {:eol, @waiting}}}
  end

  test "waiting gates take freed slots in the order they started waiting", ctx do
    first = hold_gate_slot(ctx.repo)
    second = hold_gate_slot(ctx.repo)

    [w1, w2, w3, w4] =
      for name <- ~w(w1 w2 w3 w4) do
        gate = gate_lock_port(ctx.repo, "echo #{name} ran; read -r _")
        assert_receive {^gate, {:data, {:eol, @waiting}}}
        gate
      end

    Port.close(first)
    assert_receive {^w1, {:data, {:eol, "w1 ran"}}}
    refute_ran([w2, w3, w4])

    Port.close(second)
    assert_receive {^w2, {:data, {:eol, "w2 ran"}}}
    refute_ran([w3, w4])

    Port.close(w1)
    assert_receive {^w3, {:data, {:eol, "w3 ran"}}}
    refute_ran([w4])

    Port.close(w2)
    assert_receive {^w4, {:data, {:eol, "w4 ran"}}}
  end

  test "a gate waits behind an earlier live ticket, even with a slot free", ctx do
    first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)
    waiting = gate_lock_port(ctx.repo, "echo waiting ran; read -r _")
    assert_receive {^waiting, {:data, {:eol, @waiting}}}

    # A ticket held by a live process that never takes a slot stands for a
    # gate that started waiting first and has yet to poll.
    holder = hold_ticket(ctx.repo, "1000000000000000.1")
    Port.close(first)
    refute_ran([waiting])

    Port.close(holder)
    assert_receive {^waiting, {:data, {:eol, "waiting ran"}}}
  end

  # macOS's /bin/bash has no EPOCHREALTIME, so its gates count whole seconds.
  test "gates under macOS's bash 3.2 queue by the second they started waiting", ctx do
    _first = hold_gate_slot(ctx.repo)
    earlier = hold_ticket(ctx.repo, "#{System.os_time(:second) - 1}000000.1")

    old_bash = gate_lock_port(ctx.repo, "echo old bash ran; read -r _", bash: "/bin/bash")
    assert_receive {^old_bash, {:data, {:eol, @waiting}}}
    later = gate_lock_port(ctx.repo, "echo later ran")
    assert_receive {^later, {:data, {:eol, @waiting}}}

    # One slot is free, so if `later` sorted first it would take it.
    Port.close(earlier)
    assert_receive {^old_bash, {:data, {:eol, "old bash ran"}}}
  end

  # A gate on the script from before tickets waits for the `queue` lock,
  # then tries the slots; the head of the tickets holds that lock.
  test "the head of the tickets keeps gates on the old script from the slots", ctx do
    first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)
    head = gate_lock_port(ctx.repo, "echo head ran; read -r _")
    assert_receive {^head, {:data, {:eol, @waiting}}}

    old = old_script_waiter(ctx.repo)
    refute_ran([old])
    Port.close(first)
    assert_receive {^head, {:data, {:eol, "head ran"}}}
    assert_receive {^old, {:data, {:eol, "old queued"}}}
  end

  test "a gate lets the old script's lock go while it is not the head, then takes it back",
       ctx do
    _first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)
    head = gate_lock_port(ctx.repo, "echo head ran")
    assert_receive {^head, {:data, {:eol, @waiting}}}
    assert await_queue(ctx.repo, :locked)

    # As a gate under bash before 5 that started in the same second would.
    ahead = hold_ticket(ctx.repo, "1000000000000000.1")
    assert await_queue(ctx.repo, :free)

    Port.close(ahead)
    assert await_queue(ctx.repo, :locked)
  end

  test "a gate takes a free slot while a gate on the old script holds its lock", ctx do
    old = old_script_waiter(ctx.repo)
    assert_receive {^old, {:data, {:eol, "old queued"}}}

    gate = gate_lock_port(ctx.repo, "echo ran")
    assert_receive {^gate, {:data, {:eol, "ran"}}}
    assert_receive {^gate, {:exit_status, 0}}
  end

  test "a gate whose ticket goes missing gives up, saying so", ctx do
    _first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)
    gate = gate_lock_port(ctx.repo, "echo ran")
    assert_receive {^gate, {:data, {:eol, @waiting}}}

    [ticket] = tickets(ctx.repo)
    File.rm!(Path.join(ctx.repo, ".git/meerkat-gate-lock/waiting/#{ticket}"))

    assert_receive {^gate, {:data, {:eol, "gate-lock: this gate's ticket " <> rest}}}
    assert String.ends_with?(rest, "/#{ticket} is gone.")
    assert_receive {^gate, {:exit_status, 1}}
  end

  test "a gate that cannot open an earlier ticket gives up, saying so", ctx do
    waiting = Path.join(ctx.repo, ".git/meerkat-gate-lock/waiting")
    File.mkdir_p!(waiting)
    unreadable = Path.join(waiting, "1000000000000000.1")
    File.write!(unreadable, "")
    File.chmod!(unreadable, 0o000)

    gate = gate_lock_port(ctx.repo, "echo ran")

    assert_receive {^gate, {:data, {:eol, "gate-lock: cannot open " <> rest}}}
    assert String.ends_with?(rest, "/.git/meerkat-gate-lock/waiting/1000000000000000.1.")
    assert_receive {^gate, {:exit_status, 1}}
  end

  # A gate behind the head of the queue waits for an earlier ticket to go,
  # and one at the head waits for a slot; neither may burn CPU while it waits.
  test "waiting gates sleep rather than spin", ctx do
    _first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)
    head = gate_lock_port(ctx.repo, "echo head ran")
    assert_receive {^head, {:data, {:eol, @waiting}}}
    behind = gate_lock_port(ctx.repo, "echo behind ran")
    assert_receive {^behind, {:data, {:eol, @waiting}}}

    Process.sleep(2_000)
    assert cpu_seconds(head) < 0.5
    assert cpu_seconds(behind) < 0.5
  end

  test "a gate that gets no slot in time gives up, saying so, and leaves the queue", ctx do
    _first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)

    gate = gate_lock_port(ctx.repo, "echo ran", timeout: 1)
    assert_receive {^gate, {:data, {:eol, @waiting}}}

    assert_receive {^gate,
                    {:data,
                     {:eol,
                      "gate-lock: got no slot in 1s; giving up. Set MEERKAT_GATE_LOCK_TIMEOUT to wait longer."}}}

    assert_receive {^gate, {:exit_status, 1}}
    assert tickets(ctx.repo) == []
    queue = Path.join(ctx.repo, ".git/meerkat-gate-lock/queue")
    assert {_, 0} = try_lock(queue)
  end

  # The kernel drops a dead process's flock, and the child, started with the
  # slot's fd closed as the gates start theirs, never held it.
  test "a gate killed by SIGKILL frees its slot, even while its child runs on", ctx do
    killed = gate_lock_port(ctx.repo, "sleep 10 9>&- & echo held; wait")
    assert_receive {^killed, {:data, {:eol, "held"}}}
    _other = hold_gate_slot(ctx.repo)

    kill(killed)

    next = gate_lock_port(ctx.repo, "echo next ran")
    assert_receive {^next, {:data, {:eol, "next ran"}}}
  end

  test "a waiting gate killed by SIGKILL leaves the queue to the next", ctx do
    first = hold_gate_slot(ctx.repo)
    _second = hold_gate_slot(ctx.repo)

    killed = gate_lock_port(ctx.repo, "echo killed ran")
    assert_receive {^killed, {:data, {:eol, @waiting}}}
    later = gate_lock_port(ctx.repo, "echo later ran")
    assert_receive {^later, {:data, {:eol, @waiting}}}

    kill(killed)
    Port.close(first)
    assert_receive {^later, {:data, {:eol, "later ran"}}}
    assert tickets(ctx.repo) == []
  end

  describe "test-file slots" do
    test "a test file takes a free slot at once without a ticket", ctx do
      # Unwritable, so a test file that took a ticket would fail.
      waiting = Path.join(ctx.repo, ".git/meerkat-gate-lock/files/waiting")
      File.mkdir_p!(waiting)
      File.chmod!(waiting, 0o500)
      on_exit(fn -> File.chmod(waiting, 0o700) end)

      file = test_file_port(ctx.repo, "echo ran")
      assert_receive {^file, {:data, {:eol, "ran"}}}
      assert_receive {^file, {:exit_status, 0}}
    end

    test "a test file waits silently behind a live ticket, even with a slot free", ctx do
      holder = hold_ticket(ctx.repo, "1000000000000000.1", "files/waiting")

      file = test_file_port(ctx.repo, "echo ran")
      assert eventually(fn -> length(tickets(ctx.repo, "files/waiting")) == 2 end, [])

      Port.close(holder)
      assert_receive {^file, {:data, {:eol, line}}}
      assert line == "ran"
    end

    test "test-file slots are apart from the gate slots", ctx do
      _first = hold_gate_slot(ctx.repo)
      _second = hold_gate_slot(ctx.repo)

      file = test_file_port(ctx.repo, "echo ran")
      assert_receive {^file, {:data, {:eol, "ran"}}}
    end
  end

  defp test_file_port(repo, command),
    do: gate_lock_port(repo, command, lock: "test_file_lock 1")

  # Waits, as a gate on the script from before tickets does, for the `queue`
  # lock, then prints and holds it until the returned port is closed.
  defp old_script_waiter(repo) do
    File.mkdir_p!(Path.join(repo, ".git/meerkat-gate-lock"))

    Port.open({:spawn_executable, System.find_executable("bash")}, [
      :binary,
      {:line, 4096},
      args: [
        "-c",
        ~s(exec 8>>"$0"; for _ in {1..50}; do #{@lock_fd_8} && echo old queued && break; sleep 0.2; done; read -r _),
        Path.join(repo, ".git/meerkat-gate-lock/queue")
      ]
    ])
  end

  # Whether the old script's `queue` lock reaches `state` before an
  # assert_receive would give up. Each probe takes the lock for a moment,
  # so probes come 200 ms apart, leaving the gate under test room to take it.
  defp await_queue(repo, state) do
    queue = Path.join(repo, ".git/meerkat-gate-lock/queue")
    want = Map.fetch!(%{free: 0, locked: 75}, state)

    eventually(
      fn -> match?({_, ^want}, try_lock(queue)) end,
      interval: 200
    )
  end

  # One window for all the gates, so each gate does not add its own.
  defp refute_ran(gates) do
    gates = Map.from_keys(gates, true)

    receive do
      {gate, {:data, {:eol, line}}} when is_map_key(gates, gate) ->
        flunk("#{inspect(gate)} printed #{line}")
    after
      1_500 -> :ok
    end
  end

  # Holds, until the returned port is closed, a locked ticket named `name` in
  # `waiting`, locking it before it gets its name, as a waiting gate does.
  defp hold_ticket(repo, name, waiting \\ "waiting") do
    dir = Path.join(repo, ".git/meerkat-gate-lock/#{waiting}")
    File.mkdir_p!(dir)
    path = Path.join(dir, name)

    port =
      Port.open({:spawn_executable, System.find_executable("bash")}, [
        :binary,
        {:line, 4096},
        args: [
          "-c",
          ~s(p="${0%/*}/.held$$"; exec 8>"$p"; #{@lock_fd_8}; mv "$p" "$0"; echo held; read -r _),
          path
        ]
      ])

    assert_receive {^port, {:data, {:eol, "held"}}}
    port
  end

  defp tickets(repo, waiting \\ "waiting"),
    do: File.ls!(Path.join(repo, ".git/meerkat-gate-lock/#{waiting}"))

  defp kill(port) do
    {:os_pid, pid} = Port.info(port, :os_pid)
    {_, 0} = System.cmd("kill", ["-KILL", Integer.to_string(pid)])
  end

  # The CPU time, in seconds, of the port's live process tree.
  defp cpu_seconds(port) do
    {:os_pid, root} = Port.info(port, :os_pid)
    {out, 0} = System.cmd("ps", ["-A", "-o", "pid=,ppid=,time="])

    procs =
      for line <- String.split(out, "\n", trim: true),
          [pid, ppid, time] <- [String.split(line)],
          do: {String.to_integer(pid), String.to_integer(ppid), seconds(time)}

    procs |> tree([root]) |> Enum.sum()
  end

  defp tree(procs, pids) do
    children = for {pid, ppid, _} <- procs, ppid in pids, do: pid
    own = for {pid, _, time} <- procs, pid in pids, do: time
    if children == [], do: own, else: own ++ tree(procs, children)
  end

  # ps prints CPU time as [hh:]mm:ss.cc.
  defp seconds(time) do
    time
    |> String.split(":")
    |> Enum.reduce(0.0, fn part, acc -> acc * 60 + elem(Float.parse(part), 0) end)
  end

  # Runs `true` holding FILE's lock: exit 0, or 75 while another process
  # holds it. macOS has lockf(1) and Linux flock(1).
  defp try_lock(file) do
    if @lockf,
      do: System.cmd("lockf", ["-k", "-s", "-t", "0", file, "true"]),
      else: System.cmd("flock", ["-n", "-E", "75", file, "true"])
  end
end
