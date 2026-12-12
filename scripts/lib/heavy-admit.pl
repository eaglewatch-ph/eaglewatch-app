#!/usr/bin/perl
# scripts/lib/heavy-admit.pl — admission control for the machine-wide heavy-check queue.
#
#   heavy-admit.pl MODE DIR KIND MEM_MB CORES LABEL BUDGET_MEM BUDGET_CORES MAX_WAIT_MS PARENT_PID [-- ARG...]
#
#   MODE exec   wait for room, then exec ARG... (the workload itself keeps the lock)
#   MODE hold   wait for room, print "ADMITTED", then keep the lock until PARENT_PID
#               is gone or we are signalled
#   MAX_WAIT_MS 0 = wait forever; on expiry exit 75 ("queue busy")
#   PARENT_PID  the process that asked for the reservation. If it dies while we
#               are still WAITING we give up (a killed `npm run typecheck` must not
#               start tsc later). Once admitted, exec mode no longer watches it: the
#               workload keeps its reservation even if its wrapper is SIGKILLed.
#
# TIME. Every wait duration, the max-wait deadline and the 60 s reminder cadence
# use the MONOTONIC clock, so a wall-clock jump (NTP, sleep/wake, manual change)
# can neither expire a wait early nor stretch it. The wall clock is read only for
# the human-readable startedAtIso / ages in messages.
#
# WHY PERL. The lock must be released by the KERNEL exactly when the holding
# process dies (even by SIGKILL) — no pids, no clocks, no ages, no takeovers.
# That is flock(2). Node has no flock; the system perl does, and a flock
# survives exec() once FD_CLOEXEC is cleared. So the process that finally runs
# `tsc` / `eslint` / `next build` IS the lock holder: kill the wrapper above it
# and the reservation stays (correct, the work is still using the memory); kill
# the workload and the reservation is gone at once.
#
# STATE (DIR):
#   admission.lock   short mutex: held only while inventory + admit decision run
#                    (milliseconds, no process spawns inside)
#   jobs/<pid>-<rand>.json   one per admitted job: {kind, memMb, cores, label,
#                    cwd, startedAtIso}. The job holds an exclusive flock on its
#                    own file. File names are unique and never reused, so
#                    "I can flock it, so its holder is dead, so unlink it" is safe.
#
# POLICY. Static reservations against a fixed budget (memory + cores). A job
# starts as soon as its cost fits next to the live ones (backfilling; no job
# count cap, no aging). With NO other live job it always starts, even when its
# cost alone exceeds the budget (the lone-job rule).
#
# NEVER BLOCK WORK ON A BROKEN QUEUE. If the state dir cannot be used the job
# runs unqueued with a warning.

use strict;
use warnings;
use Fcntl qw(:flock F_SETFD O_RDWR O_CREAT O_EXCL);
use POSIX ();
use Time::HiRes ();
use Time::Local qw(timegm);
use JSON::PP ();
use File::Path qw(make_path);
use Cwd ();

$| = 1;
my ($mode, $dir, $kind, $mem, $cores, $label, $budget_mem, $budget_cores, $max_wait_ms, $parent, @rest) = @ARGV;
die "usage: heavy-admit.pl exec|hold DIR KIND MEM CORES LABEL BUDGET_MEM BUDGET_CORES MAX_WAIT_MS PARENT_PID [-- CMD...]\n"
  unless defined $parent && ($mode eq 'exec' || $mode eq 'hold');
shift @rest if @rest && $rest[0] eq '--';
$parent = 0 unless $parent =~ /^\d+$/;

sub mono { return Time::HiRes::clock_gettime(Time::HiRes::CLOCK_MONOTONIC()) }
my $T0 = mono();
# TEST HOOK: EW_HEAVY_TEST_WALL_JUMP_S makes the wall clock jump by that many seconds half a
# second after start, to prove no wait logic reads it. Never set outside tests.
my $WALL_JUMP = $ENV{EW_HEAVY_TEST_WALL_JUMP_S} // 0;
sub wall { return time + (($WALL_JUMP && mono() - $T0 > 0.5) ? $WALL_JUMP : 0) }

my $POLL_S = 0.25;          # retry when there is no room
my $ADMISSION_POLL_S = 0.05; # retry when another admitter holds admission.lock
my $NOTE_EVERY_S = 60;

sub fmt_age {
  my ($s) = @_;
  $s = 0 if $s < 0;
  return $s < 90 ? sprintf('%ds', $s) : sprintf('%dm%02ds', int($s / 60), $s % 60);
}

sub iso_now { return POSIX::strftime('%Y-%m-%dT%H:%M:%SZ', gmtime(wall())) }

sub iso_age {
  my ($iso) = @_;
  return 0 unless defined $iso && $iso =~ /^(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)/;
  my $t = eval { timegm($6, $5, $4, $3, $2 - 1, $1) };
  return defined $t ? wall() - $t : 0;
}

sub describe {
  my ($live) = @_;
  return 'no other check' unless @$live;
  return join(', ', map {
    my $cwd = $_->{cwd} // '';
    $cwd =~ s{/+$}{};
    my ($base) = $cwd =~ m{([^/]+)$};
    sprintf('%s in %s (%s)', $_->{kind} // '?', $base // '?', fmt_age(iso_age($_->{startedAtIso})));
  } @$live);
}

sub parent_gone { return $parent && getppid() != $parent }

# One admission attempt. Returns ($jobfh, undef) when admitted, (undef, \@live)
# when there is no room, (undef, undef) when admission.lock is busy.
sub attempt {
  open(my $adm, '>>', "$dir/admission.lock") or die "open admission.lock: $!\n";
  unless (flock($adm, LOCK_EX | LOCK_NB)) { close $adm; return (undef, undef) }
  my @live;
  my ($sum_mem, $sum_cores) = (0, 0);
  my $jobs = "$dir/jobs";
  opendir(my $dh, $jobs) or die "opendir $jobs: $!\n";
  my @names = grep { /\.json\z/ } readdir $dh;
  closedir $dh;
  for my $name (sort @names) {
    my $f = "$jobs/$name";
    open(my $jf, '<', $f) or next;
    if (flock($jf, LOCK_EX | LOCK_NB)) {
      # Lockable = its holder is dead (the kernel released the lock). The name
      # is never reused, so removing it cannot hit a live job.
      unlink $f;
      close $jf;
      next;
    }
    my $txt = do { local $/; <$jf> };
    close $jf;
    my $rec = eval { JSON::PP::decode_json($txt) };
    $rec = {} unless ref $rec eq 'HASH';
    push @live, $rec;
    $sum_mem += $rec->{memMb} // 0;
    $sum_cores += $rec->{cores} // 0;
  }
  my $fits = !@live || ($sum_mem + $mem <= $budget_mem && $sum_cores + $cores <= $budget_cores);
  unless ($fits) { close $adm; return (undef, \@live) }

  my $file;
  my $jobfh;
  for (1 .. 20) {
    $file = sprintf('%s/%d-%08x%04x.json', $jobs, $$, int(Time::HiRes::time() * 1000) & 0xffffffff, int(rand(65536)));
    last if sysopen($jobfh, $file, O_RDWR | O_CREAT | O_EXCL);
    undef $jobfh;
  }
  die "cannot create a job file in $jobs: $!\n" unless $jobfh;
  # Nobody else can be inspecting this file: inventory only runs under admission.lock.
  flock($jobfh, LOCK_EX) or die "flock job file: $!\n";
  # Flush now: hold mode never exits/execs, so a buffered record would stay empty for every other admitter.
  { my $old = select($jobfh); $| = 1; select($old); }
  print {$jobfh} JSON::PP->new->canonical->encode({
    kind => $kind, memMb => $mem + 0, cores => $cores + 0, label => $label,
    cwd => Cwd::getcwd(), startedAtIso => iso_now(),
  });
  close $adm; # releases admission.lock
  return ($jobfh, undef);
}

# Wait for room. Returns the locked job handle, or undef when the queue is
# unusable (caller runs unqueued).
sub admit {
  my $jobfh;
  eval {
    make_path("$dir/jobs");
    my $start = mono();
    my $deadline = $max_wait_ms > 0 ? $start + $max_wait_ms / 1000 : undef;
    my $last_note = 0;
    my $last_live = [];
    my $busy = sub {
      my ($why) = @_;
      print STDERR sprintf("heavy-check queue busy (waited %s, %s) - %s was NOT run; this is not a failed check. Retry later, or set EW_HEAVY_QUEUE=0 to skip the queue.\n",
        fmt_age(mono() - $start), $why, $label);
      exit 75;
    };
    while (1) {
      exit 0 if parent_gone();
      # Expiry is judged BEFORE admitting: a waiter that overslept its deadline (suspended
      # laptop, stopped process) is told the queue was busy rather than started late.
      $busy->('running: ' . describe($last_live)) if defined $deadline && mono() >= $deadline;
      my ($fh, $live) = attempt();
      if ($fh) { $jobfh = $fh; last }
      if ($live) {
        $last_live = $live;
        my $now = mono();
        if (!$last_note) {
          print STDERR sprintf("[heavy-check] %s waiting for room (needs %d MB / %d core%s; budget %d MB / %d cores) - running: %s\n",
            $kind, $mem, $cores, $cores == 1 ? '' : 's', $budget_mem, $budget_cores, describe($live));
          $last_note = $now;
        } elsif ($now - $last_note >= $NOTE_EVERY_S) {
          print STDERR sprintf("[heavy-check] still waiting (%s, %s) - running: %s\n", $kind, fmt_age($now - $start), describe($live));
          $last_note = $now;
        }
        Time::HiRes::sleep($POLL_S);
      } else {
        Time::HiRes::sleep($ADMISSION_POLL_S);
      }
    }
    1;
  } or do {
    my $err = $@; $err =~ s/\s+\z//;
    print STDERR "[heavy-check] queue unavailable ($err); running unqueued\n";
    return undef;
  };
  return $jobfh;
}

my $jobfh = admit();

if ($mode eq 'exec') {
  die "heavy-admit.pl exec: no command\n" unless @rest;
  # The workload inherits the locked descriptor and so becomes the holder.
  fcntl($jobfh, F_SETFD, 0) if $jobfh;
  $ENV{EW_HEAVY_HELD} = '1'; # a heavy check started BY this one must not queue behind it
  { no warnings "exec"; exec { $rest[0] } @rest; }
  print STDERR "[heavy-check] cannot run $rest[0]: $!\n";
  exit 127;
}

# hold: tell the parent it may start, then keep the lock until the parent dies.
# (UNQUEUED = the queue was unusable and the caller runs without a reservation; we exit at once.)
my $verdict = $jobfh ? "ADMITTED\n" : "UNQUEUED\n";
print STDOUT $verdict;
exit 0 unless $jobfh;
while (1) {
  exit 0 if parent_gone();
  Time::HiRes::sleep(0.5);
}
