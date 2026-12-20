'use strict';

require('should');
var _ = require('lodash');

describe('Profile', function ( ) {

    var baseInputs = {
        settings: {
            insulin_action_curve: 3
        }
        , basals: [
            {minutes: 0, rate: 1}
        ]
        , targets: {
            targets: [
                { offset: 0, high: 120, low: 100 }
            ]
        }
        , temptargets: [
        ]
        , isf: {
            sensitivities: [
                { offset: 0, sensitivity: 100 }
            ]
        }
        , carbratio: {
            units: 'grams'
            , schedule: [
                { offset: 0, ratio: 20 }
            ]
        }
    };

    it('should should create a profile from inputs', function () {
        var profile = require('../lib/profile')(baseInputs);
        profile.max_iob.should.equal(0);
        profile.dia.should.equal(3);
        profile.sens.should.equal(100);
        profile.current_basal.should.equal(1);
        profile.max_bg.should.equal(100);
        profile.min_bg.should.equal(100);
        profile.carb_ratio.should.equal(20);
    });


    /*
      Computed per test, not once at load.

      Mocha requires every test file before it runs any of them, so a date
      captured here is the time the *suite* started. This fixture is a
      twenty-minute temptarget created five minutes earlier, so it expired
      fifteen minutes into the run - and once the suite grew past that, this
      test began reading the fallback target of 100 instead of 80. It is a
      stale fixture rather than a regression, and it would fail the same way on
      any slow machine.
    */
    function minutesAgo(minutes) {
        return new Date(Date.now() - minutes * 60 * 1000);
    }

    it('should create a profile with temptarget set', function() {
        var profile = require('../lib/profile')(_.merge({}, baseInputs, { temptargets: [{'eventType':'Temporary Target', 'reason':'Eating Soon', 'targetTop':80, 'targetBottom':80, 'duration':20, 'created_at': minutesAgo(5)}]}));
        profile.max_iob.should.equal(0);
        profile.dia.should.equal(3);
        profile.sens.should.equal(100);
        profile.current_basal.should.equal(1);
        profile.max_bg.should.equal(80);
        profile.min_bg.should.equal(80);
        profile.carb_ratio.should.equal(20);
        profile.temptargetSet.should.equal(true);
    });


    it('should create a profile ignoring an out of date temptarget', function() {
        var profile = require('../lib/profile')(_.merge({}, baseInputs, { temptargets: [{'eventType':'Temporary Target', 'reason':'Eating Soon', 'targetTop':80, 'targetBottom':80, 'duration':20, 'created_at': minutesAgo(90)}]}));
        profile.max_iob.should.equal(0);
        profile.dia.should.equal(3);
        profile.sens.should.equal(100);
        profile.current_basal.should.equal(1);
        profile.max_bg.should.equal(100);
        profile.min_bg.should.equal(100);
        profile.carb_ratio.should.equal(20);
    });

    it('should create a profile ignoring a temptarget with 0 duration', function() {
        var profile = require('../lib/profile')(_.merge({}, baseInputs, { temptargets: [{'eventType':'Temporary Target', 'reason':'Eating Soon', 'targetTop':80, 'targetBottom':80, 'duration':0, 'created_at': minutesAgo(5)}]}));
        profile.max_iob.should.equal(0);
        profile.dia.should.equal(3);
        profile.sens.should.equal(100);
        profile.current_basal.should.equal(1);
        profile.max_bg.should.equal(100);
        profile.min_bg.should.equal(100);
        profile.carb_ratio.should.equal(20);
    });


    it('should error with invalid DIA', function () {
        var profile = require('../lib/profile')(_.merge({}, baseInputs, {settings: {insulin_action_curve: 1}}));
        profile.should.equal(-1);
    });

    it('should error with a current basal of 0', function () {
        var profile = require('../lib/profile')(_.merge({}, baseInputs, {basals: [{minutes: 0, rate: 0}]}));
        profile.should.equal(-1);
    });


    it('should set the profile model from input', function () {
        var profile = require('../lib/profile')(_.merge({}, baseInputs, {model: 554}));
        profile.model.should.equal(554);
    });


});

describe('isfLookup', function () {
    var isfLookup = require('../lib/profile/isf');

    var morningAndEvening = { units: 'mg/dL', sensitivities: [
        { offset: 0, sensitivity: 40, start: '00:00:00' }
        , { offset: 720, sensitivity: 80, start: '12:00:00' }
    ] };

    it('should pick the segment covering the given time', function () {
        isfLookup(morningAndEvening, new Date('2024-01-01T06:00:00')).should.equal(40);
        isfLookup(morningAndEvening, new Date('2024-01-01T18:00:00')).should.equal(80);
    });

    it('should not carry a previous schedule over to the next call', function () {
        // regression: a module-level cache used to pin the first answer for the
        // lifetime of the process, so an edited ISF profile was ignored
        var low = { units: 'mg/dL', sensitivities: [{ offset: 0, sensitivity: 50, start: '00:00:00' }] };
        var high = { units: 'mg/dL', sensitivities: [{ offset: 0, sensitivity: 100, start: '00:00:00' }] };
        var when = new Date('2024-01-01T12:00:00');
        isfLookup(low, when).should.equal(50);
        isfLookup(high, when).should.equal(100);
        isfLookup(low, when).should.equal(50);
    });

    it('should not mutate the schedule it was given', function () {
        var schedule = { units: 'mg/dL', sensitivities: [{ offset: 0, sensitivity: 55, start: '00:00:00' }] };
        var before = JSON.stringify(schedule);
        isfLookup(schedule, new Date('2024-01-01T09:00:00'));
        JSON.stringify(schedule).should.equal(before);
    });

    it('should reject a schedule that does not start at midnight', function () {
        isfLookup({ sensitivities: [{ offset: 60, sensitivity: 40 }] }, new Date('2024-01-01T09:00:00')).should.equal(-1);
    });
});
